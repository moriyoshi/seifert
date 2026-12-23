import { z } from "zod";
import type { JobKind, JobPhase } from "./job-state.js";
import { STACK_NAME_RULE } from "./stack-registry.js";
import { RECORD_ID } from "./store.js";

/**
 * The `Executor` port (ARCHITECTURE.md, "Ports" and "Runner"): start the runner for one job, ask
 * how it is doing, and cancel it.
 *
 * - **What the runner gets.** The job ID and nothing else: the environment variable
 *   {@link RUNNER_JOB_ID_ENV} (an ECS container override, a CodeBuild environment override; the
 *   Lambda executor's invocation payload `{ "jobId": ... }` in S9). The runner loads its job from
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
export interface Executor {
  start(job: ExecutorJob): Promise<ExecutorHandle>;
  status(handle: ExecutorHandle): Promise<ExecutorStatus>;
  cancel(handle: ExecutorHandle, reason?: string): Promise<void>;
}

/** The environment variable that carries the job ID to the runner. */
export const RUNNER_JOB_ID_ENV = "SEIFERT_JOB_ID";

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
