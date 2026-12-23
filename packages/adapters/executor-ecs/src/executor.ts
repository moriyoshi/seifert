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
  type Logger,
  RECORD_ID,
} from "@moriyoshi/seifert-core";
import {
  type EcsRunnerSettings,
  RUNNER_STARTED_BY,
  runTaskRequest,
} from "./run-task.js";

export interface EcsExecutorOptions extends EcsRunnerSettings {
  region: string;
  endpoint: string;
  maxTimeoutSec: number;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  requestTimeoutMs?: number;
  overallTimeoutMs?: number;
  clock: Clock;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Logger;
}

export const EXECUTOR_ID = "executor-ecs";

interface EcsTask {
  taskArn?: string;
  lastStatus?: string;
  desiredStatus?: string;
  stopCode?: string;
  stoppedReason?: string;
  containers?: { name?: string; exitCode?: number }[];
  tags?: { key?: string; value?: string }[];
}

const STARTING = new Set(["PROVISIONING", "PENDING", "ACTIVATING"]);
const STOPPING = new Set(["DEACTIVATING", "STOPPING", "DEPROVISIONING"]);
const DENIED = new Set(["AccessDeniedException", "UnauthorizedOperation"]);

/**
 * The ECS Fargate executor (ARCHITECTURE.md, "Timeouts": ECS has no native limit, so the
 * workflow's backstop stops the task). `RunTask`, `DescribeTasks` and `StopTask` over the JSON 1.1
 * API with SigV4; no AWS SDK.
 *
 * Cancellation: `StopTask` makes ECS send SIGTERM to the runner container, wait the container's
 * `stopTimeout`, then SIGKILL. The runner treats SIGTERM as cancellation: one SIGINT to Terraform,
 * the hard stop after its cancel grace (60 s by default), SIGKILL to Terraform's group 10 s
 * later, then its report. The `ecs-runner` module sets `stopTimeout` to Fargate's maximum of 120 s,
 * which covers that path with time left for the report; the runner's cancel grace must stay below
 * about 100 s for it to hold.
 */
export class EcsExecutor implements Executor {
  constructor(private readonly options: EcsExecutorOptions) {}

  private async call(
    action: "RunTask" | "DescribeTasks" | "StopTask" | "ListTasks",
    body: unknown,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await awsRequest({
        service: "ecs",
        region: this.options.region,
        url: `${this.options.endpoint}/`,
        method: "POST",
        body: JSON.stringify(body),
        protocol: "json",
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": `AmazonEC2ContainerServiceV20141113.${action}`,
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
      this.options.logger?.warn("ECS executor request failed", {
        action,
        code: error.code,
      });
      if (error.code && DENIED.has(error.code))
        throw new ExecutorError(
          "denied",
          `ECS refused ${action} (${error.code})`,
        );
      if (
        error.code === "InvalidParameterException" ||
        error.code === "ClientException"
      )
        throw new ExecutorError(
          "invalid",
          `ECS refused ${action} (${error.code})`,
        );
      throw new ExecutorError(
        error.code === "CredentialsUnavailable" ? "denied" : "unavailable",
        `ECS could not be asked to ${action} (${error.code ?? error.status ?? "error"})`,
      );
    }
    return (await response.json()) as Record<string, unknown>;
  }

  async start(job: ExecutorJob): Promise<ExecutorHandle> {
    checkExecutorJob(job, this.options.maxTimeoutSec);
    if (executorRunId(job).length > 64)
      throw new ExecutorError(
        "invalid",
        "<jobId>.<phase> is longer than ECS's 64-character clientToken",
      );
    const result = await this.call(
      "RunTask",
      runTaskRequest(this.options, {
        jobId: job.jobId,
        stack: job.stack,
        phase: job.phase,
        ...(job.planId === undefined ? {} : { planId: job.planId }),
      }),
    );
    const tasks = (result.tasks ?? []) as EcsTask[];
    const failures = (result.failures ?? []) as { reason?: string }[];
    const task = tasks[0];
    if (tasks.length !== 1 || !task?.taskArn || failures.length) {
      const reason = failures[0]?.reason ?? "no task";
      throw new ExecutorError(
        /^RESOURCE:|capacity/i.test(reason) ? "capacity" : "unavailable",
        `ECS did not start the runner (${reason})`,
      );
    }
    return {
      executor: EXECUTOR_ID,
      id: task.taskArn,
      jobId: job.jobId,
      phase: job.phase,
      startedAt: this.options.clock.now(),
      details: { cluster: this.options.cluster },
    };
  }

  private async describe(handle: ExecutorHandle): Promise<EcsTask | null> {
    if (handle.executor !== EXECUTOR_ID)
      throw new ExecutorError("invalid", `not an ${EXECUTOR_ID} handle`);
    const cluster = handle.details?.cluster ?? this.options.cluster;
    const result = await this.call("DescribeTasks", {
      cluster,
      tasks: [handle.id],
      include: ["TAGS"],
    });
    const task = ((result.tasks ?? []) as EcsTask[]).find(
      (t) => t.taskArn === handle.id,
    );
    if (!task) return null;
    // A task that is not this job's (a handle edited in the store) is not one to report or stop.
    const tag = (key: string) => task.tags?.find((t) => t.key === key)?.value;
    if (tag("seifert:job") !== handle.jobId) return null;
    if (handle.phase !== undefined && tag("seifert:phase") !== handle.phase)
      return null;
    return task;
  }

  async status(handle: ExecutorHandle): Promise<ExecutorStatus> {
    const task = await this.describe(handle);
    if (!task) return { state: "gone" };
    const last = task.lastStatus ?? "";
    if (last === "STOPPED") {
      const exitCode = task.containers?.find(
        (c) => c.name === this.options.containerName,
      )?.exitCode;
      return {
        state: "stopped",
        ...(typeof exitCode === "number" ? { exitCode } : {}),
        ...(task.stopCode ? { reason: task.stopCode } : {}),
      };
    }
    if (STOPPING.has(last) || task.desiredStatus === "STOPPED")
      return { state: "stopping" };
    if (STARTING.has(last)) return { state: "starting" };
    if (last === "RUNNING") return { state: "running" };
    return { state: "starting" };
  }

  /**
   * The job's task: `ListTasks` of the runner tasks (`startedBy`, running and recently stopped,
   * at most 10 pages of 100), then `DescribeTasks` for the one tagged with the job.
   */
  async find(run: ExecutorRun): Promise<ExecutorHandle | null> {
    const { jobId, phase } = run;
    if (!RECORD_ID.test(jobId))
      throw new ExecutorError("invalid", "jobId is not a record id");
    for (const desiredStatus of ["RUNNING", "STOPPED"] as const) {
      let nextToken: string | undefined;
      for (let page = 0; page < 10; page++) {
        const listed = await this.call("ListTasks", {
          cluster: this.options.cluster,
          startedBy: RUNNER_STARTED_BY,
          desiredStatus,
          maxResults: 100,
          ...(nextToken ? { nextToken } : {}),
        });
        const arns = ((listed.taskArns ?? []) as unknown[]).filter(
          (arn): arn is string => typeof arn === "string",
        );
        for (let i = 0; i < arns.length; i += 100) {
          const described = await this.call("DescribeTasks", {
            cluster: this.options.cluster,
            tasks: arns.slice(i, i + 100),
            include: ["TAGS"],
          });
          const tagged = (t: EcsTask, key: string) =>
            t.tags?.find((tag) => tag.key === key)?.value;
          const task = ((described.tasks ?? []) as EcsTask[]).find(
            (t) =>
              tagged(t, "seifert:job") === jobId &&
              tagged(t, "seifert:phase") === phase,
          );
          if (task?.taskArn)
            return {
              executor: EXECUTOR_ID,
              id: task.taskArn,
              jobId,
              phase,
              startedAt: this.options.clock.now(),
              details: { cluster: this.options.cluster },
            };
        }
        nextToken =
          typeof listed.nextToken === "string" ? listed.nextToken : undefined;
        if (!nextToken) break;
      }
    }
    return null;
  }

  async cancel(
    handle: ExecutorHandle,
    reason = "cancelled by Seifert",
  ): Promise<void> {
    const task = await this.describe(handle);
    if (
      !task ||
      task.lastStatus === "STOPPED" ||
      task.desiredStatus === "STOPPED"
    )
      return;
    await this.call("StopTask", {
      cluster: handle.details?.cluster ?? this.options.cluster,
      task: handle.id,
      reason: reason.slice(0, 255),
    });
  }
}
