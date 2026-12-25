import { z } from "zod";
import type { JobKind, JobPhase } from "./job-state.js";
import { STACK_NAME_RULE } from "./stack-registry.js";
import { RECORD_ID } from "./store.js";

/**
 * The `Executor` port (ARCHITECTURE.md, "Ports" and "Runner"): start the runner for one job, ask
 * how it is doing, and cancel it.
 *
 * - **What the runner gets.** The job ID and nothing else: the environment variable
 *   {@link RUNNER_JOB_ID_ENV} (an ECS container override; the Lambda executor's invocation payload, {@link runnerInvocationSchema}). The runner loads its job from
 *   the store with its own session. Nothing secret travels in a start request: RunTask overrides
 *   are readable by anyone with `ecs:DescribeTasks`.
 * - **Idempotent start.** Starting the same job again returns the same run (ECS `clientToken`
 *   is the job ID), so a retried workflow step does not start a second runner.
 * - **Cancel** must lead to the runner's graceful-stop path while the runner is alive: SIGTERM
 *   to the runner (ECS `StopTask`, `docker stop`), which interrupts Terraform once and stops it
 *   hard after the cancel grace. The executor's own forced stop (ECS's `stopTimeout`, then
 *   SIGKILL) must come later than the runner's grace plus the time it needs to write its report.
 *   Cancelling a stopped or unknown run does nothing.
 * - **Status** is the executor's view (`starting`, `running`, `stopping`, `stopped`, or `gone`
 *   when the executor no longer knows the run); the job's outcome is the runner's report in the
 *   store, not the exit code.
 *
 * In the AWS deployment Step Functions starts ECS tasks itself (`ecs:runTask.sync`) with the
 * parameters the ECS adapter's request builder produces; the port is what the standalone platform
 * starts runners with and what the step handlers use for status and cancel.
 */
/**
 * Executor adapters that are not supported, with the reason a deployment naming one is refused
 * (decided 2026-12-25: CodeBuild is dropped, not deferred).
 */
export const UNSUPPORTED_EXECUTORS: Readonly<Record<string, string>> = {
  "executor-codebuild":
    "CodeBuild is not supported: it runs build commands with a shell in the build image, and the runner image has no shell (a defense the provisioner rules rely on)",
};

export interface Executor {
  start(job: ExecutorJob): Promise<ExecutorHandle>;
  status(handle: ExecutorHandle): Promise<ExecutorStatus>;
  cancel(handle: ExecutorHandle, reason?: string): Promise<void>;
  /**
   * The run started for a job, if the backend still knows it (ECS lists a stopped task for about
   * an hour) for the job's phase, or null. The workflow's Finalize step uses it to make sure a run it did not start
   * itself (Step Functions' `ecs:runTask.sync`) has stopped before the lease is released: the
   * error a timed-out or aborted `.sync` state reports carries no task ARN.
   */
  find(run: ExecutorRun): Promise<ExecutorHandle | null>;
}

/**
 * One executor run: a job's phase. An `auto` job runs the runner twice (plan, then apply), so
 * idempotency (ECS `clientToken`) and `find` are per phase.
 */
export interface ExecutorRun {
  jobId: string;
  phase: JobPhase;
}
/** The run's idempotency token: `<jobId>.<phase>`. */
export function executorRunId(run: ExecutorRun): string {
  return `${run.jobId}.${run.phase}`;
}

/** The environment variable that carries the job ID to the runner. */
export const RUNNER_JOB_ID_ENV = "SEIFERT_JOB_ID";
/**
 * The job's stack and plan, passed beside the job ID (ARCHITECTURE.md, "Runner writes", decided
 * 2026-12-24): the runner tags its job-role session with them and refuses to run when its job
 * record names another stack or plan. None of them is secret.
 */
export const RUNNER_STACK_ENV = "SEIFERT_STACK";
export const RUNNER_PLAN_ID_ENV = "SEIFERT_PLAN_ID";
/**
 * The plan value of a job that has no plan (an `unlock` job). It is not a record ID, so the
 * `plans/${seifert:plan}/` prefix it opens names no plan's artifacts.
 */
export const NO_PLAN_ID = "-";

/** The runner's environment for a job, in this order: job ID, stack, plan ID. */
export function runnerEnvironment(job: {
  jobId: string;
  stack: string;
  planId?: string;
}): { name: string; value: string }[] {
  return [
    { name: RUNNER_JOB_ID_ENV, value: job.jobId },
    { name: RUNNER_STACK_ENV, value: job.stack },
    { name: RUNNER_PLAN_ID_ENV, value: job.planId ?? NO_PLAN_ID },
  ];
}

/**
 * The Lambda executor's invocation payload (S9): the same three values as
 * {@link runnerEnvironment}, the phase and the run's idempotency token. Nothing secret: an
 * invocation's payload is visible to whoever may read the function's logs or the state machine's
 * history. The runner refuses any other shape.
 */
export const runnerInvocationSchema = z.strictObject({
  jobId: z.string().regex(RECORD_ID).max(80),
  stack: z.string().regex(STACK_NAME_RULE),
  planId: z.union([z.literal(NO_PLAN_ID), z.string().regex(RECORD_ID)]),
  phase: z.enum(["plan", "apply"]),
  runId: z.string().min(1).max(96),
});
export type RunnerInvocation = z.output<typeof runnerInvocationSchema>;

export interface ExecutorJob {
  jobId: string;
  stack: string;
  kind: JobKind;
  phase: JobPhase;
  /** The plan the job produces or applies; absent for an `unlock` job. */
  planId?: string;
  /** `effectiveTimeout` of the phase; refused above the executor's `maxTimeoutSec`. */
  timeoutMs: number;
}

/** What the store keeps about a started run (JSON). */
export interface ExecutorHandle {
  /** The adapter's manifest id (`executor-ecs`). */
  executor: string;
  /** The run's identifier at the backend (an ECS task ARN, a container ID). */
  id: string;
  jobId: string;
  /** The phase the run is for. */
  phase?: JobPhase;
  startedAt: number;
  /** Adapter-specific coordinates (the ECS cluster). */
  details?: Readonly<Record<string, string>>;
}

export type ExecutorState =
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "gone";
export interface ExecutorStatus {
  state: ExecutorState;
  /** The runner's exit code once stopped, when the backend reports one. */
  exitCode?: number;
  /** Why it stopped, as the backend says it (`EssentialContainerExited`, `UserInitiated`). */
  reason?: string;
}

export type ExecutorErrorCode =
  | "invalid"
  | "too-long"
  | "denied"
  | "capacity"
  | "unavailable";

export class ExecutorError extends Error {
  override name = "ExecutorError";
  constructor(
    readonly code: ExecutorErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Refuse a job the executor cannot start, before any backend call. */
export function checkExecutorJob(
  job: ExecutorJob,
  maxTimeoutSec: number,
): ExecutorJob {
  if (!RECORD_ID.test(job.jobId))
    throw new ExecutorError("invalid", "jobId is not a record id");
  if (job.planId !== undefined && !RECORD_ID.test(job.planId))
    throw new ExecutorError("invalid", "planId is not a record id");
  if (!STACK_NAME_RULE.test(job.stack))
    throw new ExecutorError("invalid", "stack is not a stack name");
  if (!Number.isSafeInteger(job.timeoutMs) || job.timeoutMs <= 0)
    throw new ExecutorError("invalid", "timeoutMs must be a positive integer");
  if (job.timeoutMs > maxTimeoutSec * 1000)
    throw new ExecutorError(
      "too-long",
      `the job's timeout of ${job.timeoutMs} ms exceeds the executor's limit of ${maxTimeoutSec}s`,
    );
  return job;
}

/**
 * The manifest capabilities every executor states (`requiredCapabilities` in the deployment
 * schema checks them at validation):
 *
 * - `maxTimeoutSec`: the longest job it can run (the registry refuses a stack above it);
 * - `ephemeralDiskGiB`: the scratch space the runner gets (`/tmp` on a read-only root);
 * - `network`: `private-subnets` (the run has no public address; egress through the deployment's
 *   network) or `host` (the standalone host's own network);
 * - `gracefulCancel`: always `true`, the port's promise that cancel reaches the runner as SIGTERM.
 */
export const executorCapabilitySchemas = {
  maxTimeoutSec: z.number().int().positive(),
  ephemeralDiskGiB: z.number().int().positive(),
  network: z.enum(["private-subnets", "host"]),
  gracefulCancel: z.literal(true),
} as const;
