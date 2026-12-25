import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  type Clock,
  checkExecutorJob,
  type Executor,
  ExecutorError,
  type ExecutorHandle,
  type ExecutorJob,
  type ExecutorRun,
  type ExecutorStatus,
  executorRunId,
  type JobPhase,
  type Logger,
  RECORD_ID,
  type Store,
} from "@moriyoshi/seifert-core";
import { invokePayload, type LambdaRunnerSettings } from "./invoke.js";

export const EXECUTOR_ID = "executor-lambda";

/**
 * How long a run this executor invoked asynchronously counts as `starting` before the runner
 * claims it (Lambda's queue and a cold start of the image).
 */
export const START_WINDOW_MS = 5 * 60_000;
/** After Lambda's deadline for an invocation, its run has certainly ended. */
const DEADLINE_SLACK_MS = 10_000;

export interface LambdaExecutorOptions extends LambdaRunnerSettings {
  region: string;
  endpoint: string;
  maxTimeoutSec: number;
  /** The function's timeout: an invocation without a recorded deadline ends this long after it started. */
  functionTimeoutSec: number;
  /**
   * The runner's records (`RUN#<jobId>`): its phase claims, stop requests and reports. Lambda has
   * no API that lists or describes an invocation, so these are the executor's view of its runs.
   */
  store: Pick<Store, "readRunnerRecords" | "requestRunnerStop">;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  requestTimeoutMs?: number;
  overallTimeoutMs?: number;
  clock: Clock;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Logger;
}

const DENIED = new Set([
  "AccessDeniedException",
  "KMSAccessDeniedException",
  "UnrecognizedClientException",
]);

/**
 * The Lambda executor (ARCHITECTURE.md, "The Lambda executor (S9)"). The runner image runs as a
 * Lambda container image and serves one invocation at a time; the job values are the payload.
 *
 * - `start` (in-process engines only; on AWS the state machine invokes the function itself,
 *   synchronously) is an asynchronous `Invoke` (`X-Amz-Invocation-Type: Event`; the module sets
 *   no retries). Lambda's `Invoke` has no idempotency token, so a repeated start of the same run
 *   returns the run this instance invoked or the one the runner claimed, and the runner itself
 *   does nothing for a phase another invocation claimed (`START#<phase>`).
 * - `find` and `status` read the runner's records: the claim (with the invocation's request ID and
 *   Lambda's deadline), the report, a stop request. A claimed run without a report is `running`
 *   until Lambda's deadline for it has passed, then `stopped` (`function-timeout`). There is no
 *   exit code.
 * - `cancel` writes a stop request (`Store.requestRunnerStop`): Lambda has no API that stops an
 *   invocation. The runner polls for it every 10 s and takes the same graceful path as SIGTERM
 *   (one SIGINT to Terraform, the hard stop after the cancel grace, its report). Lambda's own
 *   deadline (the function timeout) is the hard stop behind it.
 */
export class LambdaExecutor implements Executor {
  /** The runs this instance invoked: run ID to handle. */
  private readonly invoked = new Map<string, ExecutorHandle>();

  constructor(private readonly options: LambdaExecutorOptions) {}

  private async invoke(payload: unknown): Promise<string> {
    let response: Response;
    try {
      response = await awsRequest({
        service: "lambda",
        region: this.options.region,
        url: `${this.options.endpoint}/2015-03-31/functions/${encodeURIComponent(this.options.functionName)}/invocations`,
        method: "POST",
        body: JSON.stringify(payload),
        // No JSON body to parse: an asynchronous invocation answers 202 with an empty body.
        protocol: "s3",
        headers: {
          "content-type": "application/json",
          "x-amz-invocation-type": "Event",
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
      this.options.logger?.warn("Lambda executor request failed", {
        code: error.code,
      });
      if (error.code && DENIED.has(error.code))
        throw new ExecutorError(
          "denied",
          `Lambda refused Invoke (${error.code})`,
        );
      if (
        error.code === "InvalidParameterValueException" ||
        error.code === "InvalidRequestContentException" ||
        error.code === "ResourceNotFoundException"
      )
        throw new ExecutorError(
          "invalid",
          `Lambda refused Invoke (${error.code})`,
        );
      if (
        error.code === "TooManyRequestsException" ||
        error.code === "ResourceConflictException"
      )
        throw new ExecutorError(
          "capacity",
          `Lambda could not take the invocation (${error.code})`,
        );
      throw new ExecutorError(
        error.code === "CredentialsUnavailable" ? "denied" : "unavailable",
        `Lambda could not be asked to invoke the runner (${error.code ?? error.status ?? "error"})`,
      );
    }
    const requestId = response.headers.get("x-amzn-requestid") ?? "";
    await response.body?.cancel();
    if (response.status !== 202 || !requestId)
      throw new ExecutorError(
        "unavailable",
        `Lambda did not queue the invocation (${response.status})`,
      );
    return requestId;
  }

  private handle(
    run: ExecutorRun,
    id: string,
    startedAt: number,
  ): ExecutorHandle {
    return {
      executor: EXECUTOR_ID,
      id,
      jobId: run.jobId,
      phase: run.phase,
      startedAt,
      details: { functionName: this.options.functionName },
    };
  }

  async start(job: ExecutorJob): Promise<ExecutorHandle> {
    checkExecutorJob(job, this.options.maxTimeoutSec);
    const runId = executorRunId(job);
    const known = this.invoked.get(runId) ?? (await this.find(job));
    if (known) return known;
    const id = await this.invoke(
      invokePayload({
        jobId: job.jobId,
        stack: job.stack,
        phase: job.phase,
        runId,
        ...(job.planId === undefined ? {} : { planId: job.planId }),
      }),
    );
    const handle = this.handle(job, id, this.options.clock.now());
    this.invoked.set(runId, handle);
    return handle;
  }

  private phaseOf(handle: ExecutorHandle): JobPhase {
    if (handle.executor !== EXECUTOR_ID)
      throw new ExecutorError("invalid", `not an ${EXECUTOR_ID} handle`);
    if (!RECORD_ID.test(handle.jobId))
      throw new ExecutorError("invalid", "jobId is not a record id");
    if (handle.phase !== "plan" && handle.phase !== "apply")
      throw new ExecutorError("invalid", "a Lambda handle names its phase");
    return handle.phase;
  }

  async status(handle: ExecutorHandle): Promise<ExecutorStatus> {
    const phase = this.phaseOf(handle);
    const records = await this.options.store.readRunnerRecords(handle.jobId);
    const start = records.starts?.[phase];
    const now = this.options.clock.now();
    if (!start) {
      // Not claimed yet: starting while this instance's own invocation may still be queued.
      const own = this.invoked.get(
        executorRunId({ jobId: handle.jobId, phase }),
      );
      return own?.id === handle.id && now < own.startedAt + START_WINDOW_MS
        ? { state: "starting" }
        : { state: "gone" };
    }
    // Another invocation claimed the phase: this one did nothing.
    if (start.invocation !== handle.id) return { state: "gone" };
    if (records.reports[phase]) return { state: "stopped", reason: "reported" };
    const deadline =
      start.deadlineAt ?? start.at + this.options.functionTimeoutSec * 1000;
    if (now > deadline + DEADLINE_SLACK_MS)
      return { state: "stopped", reason: "function-timeout" };
    if (records.stops?.[phase]) return { state: "stopping" };
    return { state: "running" };
  }

  /** The phase's claimed run, from the runner's records; null when no runner claimed it. */
  async find(run: ExecutorRun): Promise<ExecutorHandle | null> {
    if (!RECORD_ID.test(run.jobId))
      throw new ExecutorError("invalid", "jobId is not a record id");
    const start = (await this.options.store.readRunnerRecords(run.jobId))
      .starts?.[run.phase];
    return start ? this.handle(run, start.invocation, start.at) : null;
  }

  async cancel(
    handle: ExecutorHandle,
    reason = "cancelled by Seifert",
  ): Promise<void> {
    const status = await this.status(handle);
    if (status.state === "stopped" || status.state === "gone") return;
    await this.options.store.requestRunnerStop(handle.jobId, {
      phase: this.phaseOf(handle),
      at: this.options.clock.now(),
      reason: reason.slice(0, 256),
    });
  }
}
