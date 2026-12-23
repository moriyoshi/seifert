import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  checkWorkflowJobId,
  type GateResumption,
  type Logger,
  type Orchestrator,
  OrchestratorError,
  type WorkflowHandle,
} from "@moriyoshi/seifert-core";

export interface SfnOrchestratorOptions {
  region: string;
  /** A Step Functions endpoint origin (`https://states.<region>.amazonaws.com` by default). */
  endpoint: string;
  stateMachineArn: string;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  requestTimeoutMs?: number;
  overallTimeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Logger;
}

type Action =
  | "StartExecution"
  | "SendTaskSuccess"
  | "SendTaskFailure"
  | "StopExecution";

const INVALID = new Set([
  "InvalidName",
  "InvalidArn",
  "InvalidExecutionInput",
  "InvalidOutput",
  "ValidationException",
]);

/** The error name a workflow stopped by `stop` ends with. */
export const STOPPED_ERROR = "Seifert.Stopped";

/**
 * The job workflow engine over AWS Step Functions (ARCHITECTURE.md, "Components"): one Standard
 * execution per job, named by the job ID. JSON 1.0 protocol over `fetch` with SigV4; there is no
 * AWS SDK.
 *
 * - `start` is `StartExecution` with the job ID as the execution name and `{ "jobId": ... }` as
 *   the input. Step Functions answers a repeated start of a running execution with the same input
 *   with the same execution; a name already used by a closed execution is
 *   `ExecutionAlreadyExists`, which is this job's execution too, so both return the handle.
 * - `resume` is `SendTaskSuccess` with the outcome as the task's output, or `SendTaskFailure`
 *   when the outcome is `{ "failure": { "error", "cause"? } }`. A token Step Functions no longer
 *   waits on (`TaskTimedOut`: expired or already closed) is `conflict`; an unknown one
 *   (`TaskDoesNotExist`, `InvalidToken`) `not-found`. Step Functions does not tie a token to an
 *   execution, so the job ID is checked only for its form.
 * - `stop` is `StopExecution`; an unknown execution is a no-op. Stopping an execution runs none of
 *   its Catch blocks, so the API stops only workflows whose job holds no lease; a leased job is
 *   cancelled through `Scheduler.requestCancel`, which the workflow's Watch state acts on.
 */
export class SfnOrchestrator implements Orchestrator {
  private readonly executionPrefix: string;

  constructor(private readonly options: SfnOrchestratorOptions) {
    // arn:aws:states:<region>:<account>:stateMachine:<name> -> ...:execution:<name>:
    this.executionPrefix = `${options.stateMachineArn.replace(":stateMachine:", ":execution:")}:`;
  }

  /** The execution ARN of a job's workflow. */
  executionArn(jobId: string): string {
    return `${this.executionPrefix}${jobId}`;
  }

  private async call(
    action: Action,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await awsRequest({
        service: "states",
        region: this.options.region,
        url: `${this.options.endpoint}/`,
        method: "POST",
        body: JSON.stringify(body),
        protocol: "json",
        headers: {
          "content-type": "application/x-amz-json-1.0",
          "x-amz-target": `AWSStepFunctions.${action}`,
        },
        credentials: this.options.credentials,
        fetch: this.options.fetch,
        sleep: this.options.sleep,
        random: this.options.random,
        requestTimeoutMs: this.options.requestTimeoutMs,
        overallTimeoutMs: this.options.overallTimeoutMs,
      });
    } catch (error) {
      if (!(error instanceof AwsRequestError)) throw error;
      this.options.logger?.warn("Step Functions request failed", {
        action,
        code: error.code,
      });
      throw error;
    }
    const text = await response.text();
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  private failure(action: Action, error: unknown): OrchestratorError {
    if (!(error instanceof AwsRequestError)) throw error;
    if (error.code && INVALID.has(error.code))
      return new OrchestratorError(
        "invalid",
        `Step Functions refused ${action} as malformed (${error.code})`,
      );
    return new OrchestratorError(
      "unavailable",
      `Step Functions could not be asked to ${action} (${error.code ?? error.status ?? "error"})`,
    );
  }

  async start({ jobId }: { jobId: string }): Promise<WorkflowHandle> {
    checkWorkflowJobId(jobId);
    try {
      const result = await this.call("StartExecution", {
        stateMachineArn: this.options.stateMachineArn,
        name: jobId,
        input: JSON.stringify({ jobId }),
      });
      const arn = result.executionArn;
      if (typeof arn !== "string" || arn !== this.executionArn(jobId))
        throw new OrchestratorError(
          "unavailable",
          "Step Functions answered StartExecution oddly",
        );
      return { jobId, id: arn };
    } catch (error) {
      if (error instanceof OrchestratorError) throw error;
      if (
        error instanceof AwsRequestError &&
        error.code === "ExecutionAlreadyExists"
      )
        return { jobId, id: this.executionArn(jobId) };
      throw this.failure("StartExecution", error);
    }
  }

  async resume(gate: GateResumption): Promise<void> {
    checkWorkflowJobId(gate.jobId);
    if (
      typeof gate.token !== "string" ||
      !gate.token ||
      gate.token.length > 2048
    )
      throw new OrchestratorError("not-found", "no gate waits with this token");
    const outcome = gate.outcome;
    const failure =
      outcome !== null &&
      typeof outcome === "object" &&
      !Array.isArray(outcome) &&
      outcome.failure !== null &&
      typeof outcome.failure === "object" &&
      !Array.isArray(outcome.failure) &&
      typeof outcome.failure.error === "string"
        ? outcome.failure
        : undefined;
    const action: Action = failure ? "SendTaskFailure" : "SendTaskSuccess";
    try {
      await this.call(
        action,
        failure
          ? {
              taskToken: gate.token,
              error: String(failure.error).slice(0, 256),
              ...(typeof failure.cause === "string"
                ? { cause: failure.cause.slice(0, 32768) }
                : {}),
            }
          : { taskToken: gate.token, output: JSON.stringify(outcome) },
      );
    } catch (error) {
      if (error instanceof AwsRequestError) {
        if (error.code === "TaskTimedOut")
          throw new OrchestratorError(
            "conflict",
            "the gate is no longer waiting (already resumed or expired)",
          );
        if (error.code === "TaskDoesNotExist" || error.code === "InvalidToken")
          throw new OrchestratorError(
            "not-found",
            "no gate waits with this token",
          );
      }
      throw this.failure(action, error);
    }
  }

  async stop({ jobId }: { jobId: string }, reason: string): Promise<void> {
    checkWorkflowJobId(jobId);
    try {
      await this.call("StopExecution", {
        executionArn: this.executionArn(jobId),
        error: STOPPED_ERROR,
        cause: String(reason).slice(0, 32768),
      });
    } catch (error) {
      if (
        error instanceof AwsRequestError &&
        error.code === "ExecutionDoesNotExist"
      )
        return;
      throw this.failure("StopExecution", error);
    }
  }
}
