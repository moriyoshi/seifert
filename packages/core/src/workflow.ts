/**
 * The job workflow's step handlers (ARCHITECTURE.md, "Components" and "Timeouts"; the `steps`
 * role). Both workflow engines drive the same steps in the same order: Step Functions through the
 * state machine `orchestrator-sfn` generates (each step a Lambda invocation, the executor run
 * `ecs:runTask.sync`), and `orchestrator-inprocess` with timers in one process (the executor run
 * through the `Executor` port, `launch` and `poll`).
 *
 * Every step takes the workflow's state (JSON, {@link workflowStateSchema}) and returns the next
 * state, whose `next` names what the engine does next:
 *
 * - `lease`: WaitForLease now; `leaseWait`: wait (the engine's poll interval), then WaitForLease;
 * - `beforeRun`: the lease is held, copy the runner's inputs and record `executor.started`;
 * - `run`: start the runner and wait for it to stop (the executor's own timeout from
 *   `run.timeoutSeconds`), watching for a cancellation request meanwhile;
 * - `finalize`: make sure the executor has stopped, turn the runner's report into the job's
 *   outcome and release the lease; `stopWait`: the executor is still stopping, wait, then
 *   Finalize again;
 * - `gate`: the approval gate; `gateWait`: the gate stored the task token it was called with and
 *   waits for `Orchestrator.resume`, after which the gate runs again (TODO(S7): the gate's
 *   stages; S6b's placeholder gate never waits); `done`: the workflow ends.
 *
 * Steps are idempotent under the engines' retries: each reads the job, acts only from the status
 * it expects, and a step that finds its work already done returns the same next state. Any error
 * a step throws is caught by the engine and routed to Finalize (with `failure`), so the lease is
 * always released, and released only once the executor has stopped.
 */
import { z } from "zod";
import {
  type Executor,
  type ExecutorHandle,
  executorRunId,
  NO_PLAN_ID,
} from "./executor.js";
import { LEASED_STATUSES, TERMINAL_STATUSES } from "./job-state.js";
import type { Clock, Logger } from "./ports.js";
import {
  type FinishEvent,
  type FinishExtras,
  type PlanResult,
  type Scheduler,
  takesLease,
} from "./scheduler.js";
import { type PinnedSource, type Source, TREE_DIGEST } from "./sources.js";
import type { StackEntryView } from "./stack-registry.js";
import {
  type JobRecord,
  type JobRunInputs,
  type JsonValue,
  RECORD_ID,
  type StackSnapshot,
  type Store,
} from "./store.js";
import { sourceTokenContext, type Vault } from "./vault.js";

/**
 * The job values the state machine's executor tasks read, as JSONata expressions over the
 * workflow state (`run`, written by the BeforeRun step). Both the state machine
 * (`orchestrator-sfn`) and the executors' descriptors (`executor-ecs`'s `runTaskRequest` and
 * `toStatesParameters`) read them, so they live here: `toStatesParameters(runTaskRequest(settings,
 * STATE_MACHINE_RUN))`.
 */
export const STATE_MACHINE_RUN = {
  jobId: "{% $states.input.run.jobId %}",
  stack: "{% $states.input.run.stack %}",
  planId: "{% $states.input.run.planId %}",
  phase: "{% $states.input.run.phase %}",
  runId: "{% $states.input.run.runId %}",
} as const;

/** The error a `.sync` executor branch ends with when the runner stopped by itself. */
export const RUNNER_STOPPED_ERROR = "Seifert.RunnerStopped";
/** The executor run outlived `run.timeoutSeconds` (Step Functions `States.Timeout`). */
export const RUN_TIMED_OUT_ERROR = "Seifert.RunTimedOut";
/** The executor run failed to start or failed without a report. */
export const RUN_FAILED_ERROR = "Seifert.RunFailed";

export const WORKFLOW_NEXT = [
  "lease",
  "leaseWait",
  "beforeRun",
  "run",
  "finalize",
  "stopWait",
  "gate",
  "gateWait",
  "done",
] as const;
export type WorkflowNext = (typeof WORKFLOW_NEXT)[number];

const handleSchema = z.strictObject({
  executor: z.string().min(1).max(64),
  id: z.string().min(1).max(2048),
  jobId: z.string().regex(RECORD_ID),
  phase: z.enum(["plan", "apply"]).optional(),
  startedAt: z.number().int().nonnegative(),
  details: z.record(z.string(), z.string()).optional(),
});

/** The workflow's state, as every step receives and returns it. */
export const workflowStateSchema = z.strictObject({
  /** At most 80 characters: the job ID is the Step Functions execution name. */
  jobId: z.string().regex(RECORD_ID).max(80),
  next: z.enum(WORKFLOW_NEXT).optional(),
  /** The lease's fencing token, from WaitForLease on. */
  fencingToken: z.number().int().nonnegative().optional(),
  /** Why the job still waits for the lease (`not-head`, `held`, `needs-attention`, `contended`). */
  waiting: z.string().max(64).optional(),
  /** The executor run's parameters (the state machine's RunTask reads them). */
  run: z
    .strictObject({
      jobId: z.string().regex(RECORD_ID).max(80),
      stack: z.string().min(1).max(63),
      /** The job's plan, or `-` for an `unlock` job (`NO_PLAN_ID`). */
      planId: z.string().min(1).max(128),
      /** The executor task's timeout: the time to the hard deadline plus the exit grace. */
      timeoutSeconds: z.number().int().positive(),
      /** The deployment's executor key. */
      executor: z.string().min(1).max(64),
      phase: z.enum(["plan", "apply"]),
      /** The run's idempotency token (`executorRunId`: `<jobId>.<phase>`). */
      runId: z.string().min(1).max(96),
    })
    .optional(),
  /** The run's handle, when the engine started it through the `Executor` port. */
  handle: handleSchema.optional(),
  /** What the engine caught: a step's error, or how the executor run ended. */
  failure: z
    .strictObject({
      error: z.string().max(256),
      cause: z
        .string()
        .transform((cause) => cause.slice(0, 4096))
        .optional(),
    })
    .optional(),
  /** Finalize's checks of an executor that is still stopping. */
  stopChecks: z.number().int().nonnegative().optional(),
});
export type WorkflowState = z.output<typeof workflowStateSchema>;
export type WorkflowStateInput = z.input<typeof workflowStateSchema>;

export const WORKFLOW_STEPS = [
  "prepare",
  "waitForLease",
  "beforeRun",
  "watch",
  "finalize",
  "gate",
  "launch",
  "poll",
] as const;
export type WorkflowStep = (typeof WORKFLOW_STEPS)[number];

/** The `steps` function's event: which step, with the workflow's state. */
export const stepEventSchema = z.strictObject({
  step: z.enum(WORKFLOW_STEPS),
  state: workflowStateSchema,
});

export interface WorkflowOptions {
  store: Store;
  scheduler: Scheduler;
  /** The stack registry. */
  stacks: (name: string) => StackEntryView | undefined;
  /** The deployment's `Source` ports by `sources` key. */
  sources?: Readonly<Record<string, Source>>;
  vault: Vault;
  /** The deployment's executors by key (the stack's `executor`). */
  executors: Readonly<Record<string, Executor>>;
  clock: Clock;
  /**
   * Time after the job's hard deadline the runner has to write its report and exit before the
   * executor's own timeout stops it (`run.timeoutSeconds`). Default 60 s.
   */
  exitGraceMs?: number;
  /** Finalize's checks of a stopping executor before it gives up on it. Default 20. */
  maxStopChecks?: number;
  logger?: Pick<Logger, "warn" | "info">;
}

export interface StepContext {
  taskToken?: string;
}

/** What an engine drives: `JobWorkflow`, or a stand-in in engine tests. */
export interface WorkflowSteps {
  step(
    step: WorkflowStep,
    state: WorkflowStateInput,
    context?: StepContext,
  ): Promise<WorkflowState | (WorkflowState & { stopped: boolean })>;
}

/** A step was called with something it cannot work on (a bug or a tampered state). */
export class WorkflowError extends Error {
  override name = "WorkflowError";
}

const DEFAULT_EXIT_GRACE_MS = 60_000;
const DEFAULT_MAX_STOP_CHECKS = 20;

/** The parts of the runner's report (`RunnerReport` in `packages/runner`) the workflow reads. */
const runnerReportSchema = z.looseObject({
  status: z.string(),
  issues: z
    .array(z.looseObject({ path: z.string(), message: z.string() }))
    .default([]),
  plan: z
    .looseObject({
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      jsonSha256: z.string().regex(/^[0-9a-f]{64}$/),
      fingerprint: z.string().min(1),
      obligationFingerprints: z.record(z.string(), z.string()),
      summary: z.unknown().optional(),
      sourceDigest: z.string().regex(TREE_DIGEST).optional(),
      generator: z
        .strictObject({
          tool: z.literal("errtraq"),
          version: z.string().min(1),
          digest: z.string().regex(TREE_DIGEST),
        })
        .optional(),
    })
    .optional(),
});

const REPORT_EVENTS: Readonly<Record<string, FinishEvent["type"]>> = {
  PLANNED: "plan.completed",
  NO_APPLICABLE_CHANGES: "plan.noApplicableChanges",
  SUCCEEDED: "apply.completed",
  PRECONDITION_FAILED: "precondition.failed",
  TIMED_OUT: "timed.out",
  CANCELLED: "cancelled",
  FAILED: "failed",
};

function finishEvent(type: FinishEvent["type"], token: number): FinishEvent {
  return { type, fencingToken: token } as FinishEvent;
}

function snapshot(stack: StackEntryView): StackSnapshot {
  const { approval: _approval, ...rest } = stack;
  return structuredClone(rest);
}

export class JobWorkflow {
  private readonly exitGraceMs: number;
  private readonly maxStopChecks: number;

  constructor(private readonly options: WorkflowOptions) {
    this.exitGraceMs = options.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
    this.maxStopChecks = options.maxStopChecks ?? DEFAULT_MAX_STOP_CHECKS;
  }

  /**
   * Run one step. `context.taskToken` is the token an engine passes to a step that may wait for
   * `Orchestrator.resume` (TODO(S7): the gate stores it).
   */
  async step(
    step: WorkflowStep,
    input: WorkflowStateInput,
    _context: StepContext = {},
  ) {
    const state = workflowStateSchema.parse(input);
    switch (step) {
      case "prepare":
        return this.prepare(state);
      case "waitForLease":
        return this.waitForLease(state);
      case "beforeRun":
        return this.beforeRun(state);
      case "watch":
        return this.watch(state);
      case "finalize":
        return this.finalize(state);
      case "gate":
        return this.gate(state);
      case "launch":
        return this.launch(state);
      case "poll":
        return this.poll(state);
    }
  }

  private async job(jobId: string): Promise<JobRecord | null> {
    return this.options.store.getJob(jobId);
  }

  private executorOf(job: JobRecord): {
    key: string;
    executor: Executor;
  } | null {
    const key =
      job.executor?.key ?? this.options.stacks(job.stack)?.executor ?? "";
    const executor = Object.hasOwn(this.options.executors, key)
      ? this.options.executors[key]
      : undefined;
    return executor ? { key, executor } : null;
  }

  /** Where a job that is not leased goes next, from its status. */
  private resting(job: JobRecord): WorkflowNext {
    if (TERMINAL_STATUSES.has(job.status)) return "done";
    if (LEASED_STATUSES.has(job.status)) return "finalize";
    if (job.status === "QUEUED" || job.status === "WAITING_LEASE")
      return "lease";
    if (job.status === "ARMED" && job.kind === "plan") return "done";
    return "gate";
  }

  /**
   * Prepare: check the job can run at all (its stack is registered, its executor exists) and
   * route a job a restarted workflow finds mid-way to the right step.
   */
  async prepare(state: WorkflowState): Promise<WorkflowState> {
    const job = await this.job(state.jobId);
    if (!job) return { ...state, next: "done" };
    const next = this.resting(job);
    if (next !== "lease") return { ...state, next };
    const stack = this.options.stacks(job.stack);
    const refuse = async (reason: string, message: string) => {
      await this.options.scheduler.advance(
        job.id,
        { type: "failed" },
        undefined,
        {
          outcome: { reason, message },
        },
      );
      return { ...state, next: "done" as const };
    };
    if (!stack)
      return refuse(
        "stack-unknown",
        `stack ${job.stack} is not in the registry`,
      );
    if (!this.executorOf(job))
      return refuse(
        "executor-unknown",
        `stacks.${job.stack}.executor: no executor ${JSON.stringify(stack.executor)} in the deployment`,
      );
    return { ...state, next: "lease" };
  }

  /** WaitForLease over `Scheduler.acquire`; it never sleeps (the engine waits between calls). */
  async waitForLease(state: WorkflowState): Promise<WorkflowState> {
    const result = await this.options.scheduler.acquire(state.jobId);
    switch (result.outcome) {
      case "acquired":
        return {
          jobId: state.jobId,
          next: "beforeRun",
          fencingToken: result.job.fencingToken ?? 0,
        };
      case "waiting":
        return {
          jobId: state.jobId,
          next: "leaseWait",
          waiting: result.reason,
        };
      case "not-waiting":
        return { jobId: state.jobId, next: this.resting(result.job) };
      default:
        // missing, timed-out (queueTimeout), stale or cancelled: the job has ended.
        return { jobId: state.jobId, next: "done" };
    }
  }

  private runParameters(job: JobRecord, key: string): WorkflowState["run"] {
    const remaining = Math.max(
      0,
      (job.deadline ?? 0) - this.options.clock.now(),
    );
    return {
      jobId: job.id,
      stack: job.stack,
      planId: job.planId ?? NO_PLAN_ID,
      timeoutSeconds: Math.max(
        1,
        Math.ceil((remaining + this.exitGraceMs) / 1000),
      ),
      executor: key,
      phase: job.phase,
      runId: executorRunId({ jobId: job.id, phase: job.phase }),
    };
  }

  /**
   * The lease is held (`STARTING`): copy what the runner reads onto the job (the stack's entry,
   * the apply's plan record, the source access token encrypted under the job's context) and record
   * `executor.started` in the same write. The source token is minted here rather than before the
   * queue, because a GitHub installation token lasts an hour and the queue wait may be longer.
   */
  async beforeRun(state: WorkflowState): Promise<WorkflowState> {
    const job = await this.job(state.jobId);
    if (!job) return { jobId: state.jobId, next: "done" };
    const resolved = this.executorOf(job);
    if (job.status === "RUNNING" && job.fencingToken === state.fencingToken) {
      if (!resolved) throw new WorkflowError(`job ${job.id} has no executor`);
      return {
        ...state,
        next: "run",
        run: this.runParameters(job, resolved.key),
      };
    }
    if (job.status !== "STARTING") return { ...state, next: this.resting(job) };
    if (
      state.fencingToken === undefined ||
      job.fencingToken !== state.fencingToken
    )
      throw new WorkflowError(
        `job ${job.id} holds fencing token ${String(job.fencingToken)}, not ${String(state.fencingToken)}`,
      );
    const stack = this.options.stacks(job.stack);
    if (!stack)
      throw new WorkflowError(`stack ${job.stack} is not in the registry`);
    if (!resolved)
      throw new WorkflowError(
        `stacks.${job.stack}.executor: no executor ${JSON.stringify(stack.executor)}`,
      );
    const run: JobRunInputs = { stack: snapshot(stack) };
    let source: PinnedSource | undefined = job.source;
    if (job.kind === "unlock") source = await this.unlockSource(job);
    else if (job.phase === "apply") {
      const plan = job.planId
        ? await this.options.store.getPlan(job.planId)
        : null;
      if (!plan) throw new WorkflowError(`job ${job.id}'s plan is missing`);
      run.plan = {
        sha256: plan.sha256,
        jsonSha256: plan.jsonSha256,
        fingerprint: plan.fingerprint,
        obligationFingerprints: plan.obligationFingerprints,
        ...(plan.generator ? { generator: plan.generator } : {}),
      };
      // An auto job's own record has no digest; its apply phase takes the plan record's.
      if (job.kind === "auto" && plan.source) source = plan.source;
    }
    if (source) {
      const port = Object.hasOwn(this.options.sources ?? {}, source.type)
        ? this.options.sources?.[source.type]
        : undefined;
      if (!port || port.kind !== source.kind)
        throw new WorkflowError(
          `stacks.${job.stack}.source.type: no ${source.kind} source ${JSON.stringify(source.type)}`,
        );
      const access = await port.mint(source);
      if (access)
        run.sourceToken = {
          ciphertext: await this.options.vault.encrypt(
            new TextEncoder().encode(access.token),
            sourceTokenContext(job.id),
          ),
          expiresAt: access.expiresAt,
        };
    }
    const started = await this.options.scheduler.start(
      job.id,
      state.fencingToken,
      {
        run,
        ...(source ? { source } : {}),
        executor: { key: resolved.key },
      },
    );
    if (!started.ok) {
      if (started.reason === "fenced" || started.reason === "conflict")
        return { ...state, next: "finalize" };
      throw new WorkflowError(`executor.started: ${started.message}`);
    }
    return {
      ...state,
      next: "run",
      run: this.runParameters(started.job, resolved.key),
    };
  }

  /** An unlock job initializes the backend with the source of the job that left the lock. */
  private async unlockSource(
    job: JobRecord,
  ): Promise<PinnedSource | undefined> {
    const state = await this.options.store.getStackState(job.stack);
    const attention = state?.attention;
    if (!attention || attention.id !== job.unlock?.attentionId)
      throw new WorkflowError(
        `the attention unlock job ${job.id} was to clear is gone`,
      );
    const holder = await this.job(attention.jobId);
    if (!holder?.source)
      throw new WorkflowError(
        `job ${attention.jobId}, which may hold the lock, has no pinned source to initialize the backend with`,
      );
    return holder.source;
  }

  /**
   * While the executor runs: a cancellation request (`Scheduler.requestCancel`) stops it through
   * the runner's graceful stop. Returns the state unchanged.
   */
  async watch(state: WorkflowState): Promise<WorkflowState> {
    const job = await this.job(state.jobId);
    if (!job?.cancelRequested || !LEASED_STATUSES.has(job.status)) return state;
    const resolved = this.executorOf(job);
    if (!resolved) return state;
    const handle =
      state.handle ??
      (await resolved.executor.find({ jobId: job.id, phase: job.phase }));
    if (handle)
      await resolved.executor.cancel(
        handle as ExecutorHandle,
        `cancelled by ${job.cancelRequested.by}`,
      );
    return state;
  }

  /** In-process engines only: start the runner through the `Executor` port. */
  async launch(state: WorkflowState): Promise<WorkflowState> {
    const job = await this.job(state.jobId);
    if (job?.status !== "RUNNING" || !state.run)
      return { ...state, next: "finalize" };
    const resolved = this.executorOf(job);
    if (!resolved) throw new WorkflowError(`job ${job.id} has no executor`);
    const handle = await resolved.executor.start({
      jobId: job.id,
      stack: job.stack,
      kind: job.kind,
      phase: job.phase,
      ...(job.planId ? { planId: job.planId } : {}),
      timeoutMs: Math.max(1, (job.deadline ?? 0) - this.options.clock.now()),
    });
    return { ...state, handle: { ...handle } };
  }

  /** In-process engines only: whether the run has stopped. */
  async poll(
    state: WorkflowState,
  ): Promise<WorkflowState & { stopped: boolean }> {
    const job = await this.job(state.jobId);
    const resolved = job ? this.executorOf(job) : null;
    if (!state.handle || !resolved) return { ...state, stopped: true };
    const status = await resolved.executor.status(
      state.handle as ExecutorHandle,
    );
    return {
      ...state,
      stopped: status.state === "stopped" || status.state === "gone",
    };
  }

  /**
   * Finalize: make sure the executor has stopped (cancel it when it may still run: Step Functions
   * stops a `.sync` task only on a best-effort basis), then record the runner's report as the
   * job's outcome with `Scheduler.finish`, which releases the lease. An executor that died without
   * a report, or a report that says Terraform may still hold the state lock, marks the stack
   * `NEEDS_ATTENTION`. A job that never started its executor just fails.
   */
  async finalize(state: WorkflowState): Promise<WorkflowState> {
    const job = await this.job(state.jobId);
    if (!job) return { jobId: state.jobId, next: "done" };
    const { scheduler } = this.options;
    if (!LEASED_STATUSES.has(job.status)) {
      if (job.status === "QUEUED" || job.status === "WAITING_LEASE") {
        // A step before the lease failed for good: the job cannot proceed.
        await scheduler.advance(job.id, { type: "failed" }, undefined, {
          outcome: {
            reason: "workflow-error",
            message: state.failure
              ? `${state.failure.error}: ${state.failure.cause ?? ""}`.slice(
                  0,
                  1024,
                )
              : "the workflow failed before the lease",
          },
        });
        return { jobId: state.jobId, next: "done" };
      }
      return { jobId: state.jobId, next: this.resting(job) };
    }
    const token = job.fencingToken ?? 0;
    const resolved = this.executorOf(job);
    let ran = false;
    let stuck = false;
    if (job.status === "RUNNING" && resolved) {
      const handle =
        (state.handle as ExecutorHandle | undefined) ??
        (await resolved.executor.find({ jobId: job.id, phase: job.phase }));
      if (handle) {
        ran = true;
        const status = await resolved.executor.status(handle);
        if (status.state !== "stopped" && status.state !== "gone") {
          const checks = state.stopChecks ?? 0;
          if (checks < this.maxStopChecks) {
            await resolved.executor.cancel(
              handle,
              state.failure?.error === RUN_TIMED_OUT_ERROR ||
                state.failure?.error === "States.Timeout"
                ? "the job's backstop timeout passed"
                : "the job's workflow is finishing",
            );
            return {
              ...state,
              next: "stopWait",
              stopChecks: checks + 1,
              handle: { ...handle },
            };
          }
          stuck = true;
          this.options.logger?.warn("executor did not stop", {
            jobId: job.id,
            checks,
          });
        }
      }
    }
    const records = await this.options.store.readRunnerRecords(job.id);
    const recorded = records.reports[job.phase];
    const parsed = recorded
      ? runnerReportSchema.safeParse(recorded.report)
      : undefined;
    let event: FinishEvent;
    const extras: FinishExtras = {};
    if (recorded && parsed?.success && !stuck) {
      const report = parsed.data;
      const type = REPORT_EVENTS[report.status] ?? "failed";
      event = finishEvent(type, token);
      if (recorded.lock) extras.lock = recorded.lock;
      extras.outcome = {
        reason: report.status.toLowerCase(),
        ...(report.issues.length
          ? {
              message: report.issues
                .map((i) => `${i.path}: ${i.message}`)
                .join("; ")
                .slice(0, 1024),
            }
          : {}),
      };
      if (type === "plan.completed") {
        if (!report.plan) event = finishEvent("failed", token);
        else
          extras.plan = {
            sha256: report.plan.sha256,
            jsonSha256: report.plan.jsonSha256,
            fingerprint: report.plan.fingerprint,
            obligationFingerprints: report.plan.obligationFingerprints,
            ...(report.plan.summary === undefined
              ? {}
              : { summary: report.plan.summary as JsonValue }),
            ...(report.plan.sourceDigest
              ? { sourceDigest: report.plan.sourceDigest }
              : {}),
            ...(report.plan.generator
              ? { generator: report.plan.generator }
              : {}),
          } satisfies PlanResult;
      }
    } else {
      const timedOut =
        state.failure?.error === RUN_TIMED_OUT_ERROR ||
        state.failure?.error === "States.Timeout" ||
        (job.deadline !== undefined && this.options.clock.now() > job.deadline);
      event = finishEvent(timedOut ? "timed.out" : "failed", token);
      extras.outcome = {
        reason: stuck
          ? "executor-did-not-stop"
          : ran
            ? recorded
              ? "report-unreadable"
              : "no-report"
            : "executor-not-started",
        ...(state.failure
          ? {
              message:
                `${state.failure.error}${state.failure.cause ? `: ${state.failure.cause}` : ""}`.slice(
                  0,
                  1024,
                ),
            }
          : {}),
      };
      // A runner that may have run Terraform and left no report may have left the lock held.
      if (ran && takesLease(job)) extras.lock = { mayBeHeld: true };
    }
    if (stuck)
      await scheduler.markNeedsAttention(job.stack, {
        jobId: job.id,
        reason: "lock-may-be-held",
      });
    let finished = await scheduler.finish(job.id, token, event, extras);
    if (
      !finished.ok &&
      (finished.reason === "fenced" || finished.reason === "invalid")
    ) {
      // The success write was refused (the lease was lost, or the report does not fit the job):
      // record a failure instead, which lands without the lease.
      finished = await scheduler.finish(
        job.id,
        token,
        { type: "failed", fencingToken: token },
        {
          ...(extras.lock ? { lock: extras.lock } : {}),
          outcome: {
            reason:
              finished.reason === "fenced" ? "lease-lost" : "report-refused",
            message: finished.message.slice(0, 1024),
          },
        },
      );
    }
    if (!finished.ok) {
      if (finished.reason === "terminal" || finished.reason === "missing")
        return { jobId: state.jobId, next: "done" };
      throw new WorkflowError(`finish: ${finished.message}`);
    }
    return { jobId: state.jobId, next: this.resting(finished.job) };
  }

  /**
   * The approval gate. TODO(S7): the stages as `waitForTaskToken` states, the evaluator and
   * `Orchestrator.resume`. Until then only a stack with `approval: none` and without credential
   * slots is armed at once (its plan, and an auto job continues into its apply phase); a stack
   * with a policy or slots is refused at submission (`stacks.<name>.approval`,
   * `stacks.<name>.credentials.slots`); one whose registry entry gained them since stays
   * `PLANNED`.
   */
  async gate(state: WorkflowState): Promise<WorkflowState> {
    const { scheduler } = this.options;
    for (let round = 0; round < 4; round++) {
      const job = await this.job(state.jobId);
      if (!job) return { jobId: state.jobId, next: "done" };
      const stack = this.options.stacks(job.stack);
      const gated = !(
        stack?.approval === "none" && stack.credentials.slots.length === 0
      );
      let result: Awaited<ReturnType<Scheduler["advance"]>> | undefined;
      if (job.status === "PLANNED") {
        if (gated) return { jobId: state.jobId, next: "done" };
        result = await scheduler.advance(job.id, { type: "approval.met" });
      } else if (job.status === "AWAITING_CREDENTIALS") {
        if (gated) return { jobId: state.jobId, next: "done" };
        result = await scheduler.advance(job.id, { type: "credentials.met" });
      } else if (job.status === "ARMED" && job.kind === "auto")
        result = await scheduler.advance(job.id, { type: "apply.queued" });
      else return { jobId: state.jobId, next: this.resting(job) };
      if (!result.ok && result.reason !== "conflict")
        throw new WorkflowError(`gate: ${result.message}`);
    }
    const job = await this.job(state.jobId);
    return { jobId: state.jobId, next: job ? this.resting(job) : "done" };
  }
}

/** The `steps` function's handler: one step of one workflow (the Lambda event). */
export async function handleStepEvent(
  workflow: JobWorkflow,
  event: unknown,
): Promise<WorkflowState> {
  const parsed = stepEventSchema.safeParse(event);
  if (!parsed.success)
    throw new WorkflowError(
      `not a step event: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  return workflow.step(parsed.data.step, parsed.data.state);
}
