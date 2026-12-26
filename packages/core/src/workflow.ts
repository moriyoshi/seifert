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
 * - `gate`: the approval gate (S7): it opens the gate and its stages, records carry-over links and
 *   turns the evaluator's result into `approval.met`, `approval.rejected` or `approval.expired`;
 * - `gateWait`: wait for a decision. The engine calls the GateWait step with a task token (Step
 *   Functions `lambda:invoke.waitForTaskToken`), which stores it on the job; the API resumes it
 *   (`Orchestrator.resume`) when a decision is recorded, or the wait times out at the evaluator's
 *   `wakeAt`; either way the gate runs again;
 * - `review` (S11a): ask the managed reviewers in `review.reviewers` for their verdicts. The engine
 *   starts the Review step without waiting for it (Step Functions: an asynchronous `Event`
 *   invocation of the `steps` function; in process: a promise it does not await) and goes on to
 *   the gate at once, so humans keep deciding while a review runs. The step records each verdict
 *   as the reviewer's decision and resumes the gate's stored wait;
 * - `notify`: deliver the state's `outbox` through the `Notifier` (at least once: the engine
 *   retries the step), then go on with `after`; `done`: the workflow ends.
 *
 * Steps are idempotent under the engines' retries: each reads the job, acts only from the status
 * it expects, and a step that finds its work already done returns the same next state. Any error
 * a step throws is caught by the engine and routed to Finalize (with `failure`), so the lease is
 * always released, and released only once the executor has stopped.
 */
import { z } from "zod";
import {
  type ApprovalPolicy,
  policyManagedReviewers,
} from "./approval-policy.js";
import {
  type ApprovalEvaluation,
  carriedApprovals,
  evaluateApproval,
  planTier,
} from "./approvals.js";
import type { AuditExporter } from "./audit-export.js";
import { type BlobStore, planBlobKey } from "./blob.js";
import { slotsStatus } from "./credential-slots.js";
import {
  type Executor,
  type ExecutorHandle,
  executorRunId,
  NO_PLAN_ID,
} from "./executor.js";
import { LEASED_STATUSES, TERMINAL_STATUSES } from "./job-state.js";
import { recordManagedReview, reviewObligations } from "./managed-review.js";
import {
  type NotificationEvent,
  type Notifier,
  notificationSource,
} from "./notifier.js";
import type { GateResumption } from "./orchestrator.js";
import { parsePlan } from "./plan-schema.js";
import type { Clock, Logger } from "./ports.js";
import { buildReviewBundle } from "./review-bundle.js";
import { bundleDigestOf, newAttemptKey } from "./review-protocol.js";
import {
  abstained,
  deliverReview,
  MAX_REVIEW_TIMEOUT_SEC,
  managedReviewerId,
  type Reviewer,
  type ReviewOutcome,
  reviewDecisionId,
} from "./reviewer.js";
import {
  type FinishEvent,
  type FinishExtras,
  type PlanResult,
  planIsCurrent,
  type Scheduler,
  type StepOutcome,
  takesLease,
} from "./scheduler.js";
import { type PinnedSource, type Source, TREE_DIGEST } from "./sources.js";
import type { StackEntryView } from "./stack-registry.js";
import {
  type DecisionRecord,
  type JobRecord,
  type JobRunInputs,
  type JsonValue,
  type ObligationScope,
  type PlanRecord,
  RECORD_ID,
  type RunCredential,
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
  "review",
  "notify",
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
  /** GateWait's timeout: the evaluator's next `wakeAt` (or a minute after a failed check). */
  gate: z
    .strictObject({ timeoutSeconds: z.number().int().positive() })
    .optional(),
  /** The decisions the gate has announced, by ID. */
  announced: z.array(z.string().regex(RECORD_ID)).max(512).optional(),
  /** The managed reviewers the Review step asks (S11a). */
  review: z
    .strictObject({
      reviewers: z
        .array(z.string().regex(/^[a-z][a-z0-9]{0,31}$/))
        .min(1)
        .max(10),
    })
    .optional(),
  /** Events the Notify step delivers, then `after` is where the workflow goes. */
  outbox: z
    .array(z.looseObject({ id: z.string() }))
    .max(64)
    .optional(),
  after: z.enum(WORKFLOW_NEXT).optional(),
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
  "gateWait",
  "review",
  "notify",
  "launch",
  "poll",
] as const;
export type WorkflowStep = (typeof WORKFLOW_STEPS)[number];

/** The `steps` function's event: which step, with the workflow's state. */
export const stepEventSchema = z.strictObject({
  step: z.enum(WORKFLOW_STEPS),
  state: workflowStateSchema,
  /** GateWait's task token (Step Functions `$states.context.Task.Token`). */
  taskToken: z.string().min(1).max(4096).optional(),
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
  /** Approval and job events (optional: without one, nothing is announced). */
  notifier?: Notifier;
  /** The audit export (optional: a deployment with an `audit` archive). */
  auditExporter?: Pick<AuditExporter, "exportStack">;
  /**
   * For GateWait to resume its own wait when a decision landed while it stored its token (the
   * API resumes the waits it sees). Required for stacks with an approval policy.
   */
  orchestrator?: { resume(gate: GateResumption): Promise<void> };
  /**
   * The deployment's managed reviewers by name (S11a), each with the time a review may take.
   * A policy naming one the runtime lacks gets its abstention (`refused`), never an approval.
   */
  reviewers?: Readonly<Record<string, ManagedReviewer>>;
  /** The plan JSON for review bundles (S11a); without it a review abstains (`bundle`). */
  blob?: Pick<BlobStore, "get">;
  /**
   * Where reviewers deliver verdicts (S11a): the API's origin; the request names
   * `<apiUrl>/v1/plans/<planId>/reviews/<reviewer>`. Without it a review abstains (`refused`).
   */
  apiUrl?: string | (() => string | undefined);
  /** The deployment's name: requests are issued by `seifert:<name>`. */
  deploymentName?: string;
  logger?: Pick<Logger, "warn" | "info">;
}

export interface ManagedReviewer {
  reviewer: Reviewer;
  /** How long the review may take, from the request (at most 1 hour). */
  timeoutMs: number;
  /** The bundle's size bound (256 KiB by default). */
  maxBundleBytes?: number;
}

/** After a review's deadline, how long the gate waits before recording `no-verdict` (a late delivery). */
export const REVIEW_GRACE_MS = 60_000;
/** The plan JSON a review bundle is built from is bounded; a larger one abstains (`bundle`). */
const MAX_REVIEW_PLAN_JSON_BYTES = 64 * 1024 * 1024;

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
      obligationChanges: z
        .record(z.string(), z.array(z.string()).max(10_000))
        .optional(),
      requiredObligations: z.array(z.string()).max(256).optional(),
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

/** The obligation scopes of a policy, for the runner to fingerprint. */
export function policyScopes(
  approval: "none" | ApprovalPolicy,
): ObligationScope[] {
  if (approval === "none") return [];
  return approval.stages.flatMap((stage) =>
    stage.obligations.map((o) => ({
      id: o.id,
      scope: structuredClone(o.scope) as JsonValue,
    })),
  );
}

/** A deterministic decision ID for a carry-over link (`c` and 40 hex digits). */
async function linkId(planId: string, decisionId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`seifert-carry-v1\0${planId}\0${decisionId}`),
    ),
  );
  return `c${[...digest]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 40)}`;
}

/** At most this long between gate checks, so a missed resumption costs little. */
const MAX_GATE_WAIT_SECONDS = 6 * 3600;
const MAX_ANNOUNCED = 512;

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
    context: StepContext = {},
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
        return this.exported(state.jobId, await this.finalize(state));
      case "gate":
        return this.exported(state.jobId, await this.gate(state));
      case "gateWait":
        return this.gateWait(state, context);
      case "review":
        return this.exported(state.jobId, await this.review(state));
      case "notify":
        return this.notify(state);
      case "launch":
        return this.launch(state);
      case "poll":
        return this.poll(state);
    }
  }

  /**
   * After Finalize and the gate: export the job's stack's new audit and decision records (best
   * effort; the export's cursor lets the next run catch up).
   */
  private async exported<T>(jobId: string, result: T): Promise<T> {
    const exporter = this.options.auditExporter;
    if (!exporter) return result;
    try {
      const job = await this.job(jobId);
      if (job) await exporter.exportStack(job.stack);
    } catch (error) {
      this.options.logger?.warn("audit export failed", {
        jobId,
        class: error instanceof Error ? error.name : "unknown",
      });
    }
    return result;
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
    // An armed plan of a stack with credential slots waits for their deadline in the gate.
    if (
      job.status === "ARMED" &&
      job.kind === "plan" &&
      job.credentials?.deadline === undefined
    )
      return "done";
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
    if (job.phase === "plan") run.obligations = policyScopes(stack.approval);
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
        obligations: plan.obligationScopes ?? [],
        ...(plan.generator ? { generator: plan.generator } : {}),
      };
      // An auto job's own record has no digest; its apply phase takes the plan record's.
      if (job.kind === "auto" && plan.source) source = plan.source;
      if (stack.credentials.slots.length) {
        const now = this.options.clock.now();
        const credentials: RunCredential[] = [];
        for (const slot of stack.credentials.slots) {
          const record = await this.options.store.getCredential(
            plan.id,
            slot.id,
            now,
          );
          if (record)
            credentials.push({
              slot: record.slot,
              planJobId: record.planJobId,
              principal: record.principal.canonicalId,
              ciphertext: record.ciphertext,
              mode: record.mode,
              accountId: record.accountId,
              expiresAt: record.expiresAt,
            });
        }
        run.credentials = credentials;
      }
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
            ...(report.plan.obligationChanges
              ? { obligationChanges: report.plan.obligationChanges }
              : {}),
            ...(report.plan.requiredObligations
              ? { requiredObligations: report.plan.requiredObligations }
              : {}),
            obligationScopes: job.run?.obligations ?? [],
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
    const next = this.resting(finished.job);
    if (TERMINAL_STATUSES.has(finished.job.status))
      return this.announce(
        { jobId: state.jobId },
        [this.finishedEvent(finished.job)],
        next,
      );
    return { jobId: state.jobId, next };
  }

  private event(
    job: JobRecord,
    type: NotificationEvent["type"],
    suffix: string,
    summary: string,
    extra: Partial<NotificationEvent> = {},
  ): NotificationEvent {
    const source = notificationSource(job.source);
    return {
      id: `${job.id}:${suffix}`,
      type,
      at: this.options.clock.now(),
      stack: job.stack,
      jobId: job.id,
      kind: job.kind,
      phase: job.phase,
      status: job.status,
      ...(job.planId ? { planId: job.planId } : {}),
      ...(source ? { source } : {}),
      summary,
      ...extra,
    };
  }

  private finishedEvent(job: JobRecord): NotificationEvent {
    return this.event(
      job,
      "job.finished",
      `finished:${job.phase}:${job.status}`,
      `${job.kind} job ${job.id} on stack ${job.stack} ended ${job.status}${job.outcome ? ` (${job.outcome.reason})` : ""}`,
    );
  }

  /** Go through Notify with these events when there is a notifier, else straight on. */
  private announce(
    state: WorkflowState,
    events: NotificationEvent[],
    next: WorkflowNext,
  ): WorkflowState {
    const { outbox: _o, after: _a, ...rest } = state;
    if (!this.options.notifier || events.length === 0) return { ...rest, next };
    return {
      ...rest,
      next: "notify",
      after: next,
      outbox: events.slice(0, 64) as unknown as WorkflowState["outbox"],
    };
  }

  /** Deliver the outbox; a failure throws, and the engine retries the step. */
  async notify(state: WorkflowState): Promise<WorkflowState> {
    const { outbox, after, ...rest } = state;
    if (this.options.notifier)
      for (const event of outbox ?? [])
        await this.options.notifier.deliver(
          event as unknown as NotificationEvent,
        );
    return { ...rest, next: after ?? "done" };
  }

  /**
   * The approval gate (ARCHITECTURE.md, "Approvals" and "The gate in Step Functions"). A stack
   * with `approval: none` arms its plan at once. Otherwise the gate opens (`gate.opened`), records
   * the carry-over links from `carryOverFrom`, opens the stages in order as the evaluator asks and
   * ends the gate as the evaluator decides: `approval.met` (then, without credential slots,
   * `credentials.met`: `ARMED`, and an `auto` job queues its apply), `approval.rejected` or
   * `approval.expired`. While it is pending the workflow waits in GateWait. Then the credential
   * slots (S8): the plan waits in `AWAITING_CREDENTIALS` (GateWait again) until every slot holds
   * lasting credentials (`credentials.met`: `ARMED`) or the stack's `credentials.timeout` passes
   * (`credentials.expired`); an armed plan job of a stack with slots waits until their deadline
   * and then ends `CREDENTIALS_EXPIRED` unless an apply applied it.
   */
  async gate(state: WorkflowState): Promise<WorkflowState> {
    const { scheduler } = this.options;
    const events: NotificationEvent[] = [];
    const announced = new Set(state.announced ?? []);
    const base: WorkflowState = {
      jobId: state.jobId,
      ...(state.announced ? { announced: state.announced } : {}),
    };
    const finish = (next: WorkflowNext, extra: Partial<WorkflowState> = {}) =>
      this.announce(
        {
          ...base,
          ...extra,
          ...(announced.size
            ? { announced: [...announced].slice(-MAX_ANNOUNCED) }
            : {}),
        },
        events,
        next,
      );
    const check = (result: StepOutcome) => {
      if (!result.ok && result.reason !== "conflict")
        throw new WorkflowError(`gate: ${result.message}`);
    };
    for (let round = 0; round < 24; round++) {
      const job = await this.job(state.jobId);
      if (!job) return finish("done");
      const stack = this.options.stacks(job.stack);
      if (job.kind !== "plan" && job.kind !== "auto")
        return finish(this.resting(job));
      if (!stack) return finish("done");
      const policy = stack.approval;
      if (job.status === "PLANNED") {
        if (policy === "none")
          check(
            await scheduler.advance(
              job.id,
              { type: "approval.met" },
              undefined,
              {
                from: "PLANNED",
              },
            ),
          );
        else {
          if (!this.options.orchestrator)
            throw new WorkflowError(
              "the gate of an approval policy needs the orchestrator to resume its wait",
            );
          check(
            await scheduler.advance(
              job.id,
              { type: "gate.opened" },
              undefined,
              {
                from: "PLANNED",
              },
            ),
          );
        }
        continue;
      }
      if (job.status === "AWAITING_APPROVAL") {
        const plan = job.planId
          ? await this.options.store.getPlan(job.planId)
          : null;
        if (!plan) throw new WorkflowError(`job ${job.id}'s plan is missing`);
        if (policy === "none") {
          check(
            await scheduler.advance(
              job.id,
              { type: "approval.met" },
              undefined,
              {
                from: "AWAITING_APPROVAL",
              },
            ),
          );
          continue;
        }
        const stackState = await this.options.store.getStackState(job.stack);
        if (!planIsCurrent(plan, stackState)) {
          // Another apply made it stale: the sweep marks it; the gate ends here.
          check(
            await scheduler.advance(job.id, { type: "stale" }, undefined, {
              from: "AWAITING_APPROVAL",
              outcome: {
                reason: "plan-stale",
                message: "another apply changed the stack",
              },
            }),
          );
          continue;
        }
        if (job.gate && !job.gate.linked) {
          await this.linkCarriedApprovals(job, plan, policy);
          check(
            await scheduler.updateGate(job.id, "AWAITING_APPROVAL", (gate) =>
              gate.linked ? null : { ...gate, linked: true },
            ),
          );
          continue;
        }
        const decisions = await this.options.store.listDecisions(plan.id);
        for (const decision of decisions)
          if (!announced.has(decision.id)) {
            announced.add(decision.id);
            events.push(this.decisionEvent(job, decision));
          }
        const now = this.options.clock.now();
        const evaluation = evaluateApproval({
          policy,
          plan,
          decisions,
          requester: job.requester.canonicalId,
          ...(job.gate ? { gate: job.gate } : {}),
          now,
        });
        if (evaluation.state === "pending" && evaluation.openNext) {
          const stage = evaluation.openNext;
          check(
            await scheduler.updateGate(job.id, "AWAITING_APPROVAL", (gate) =>
              gate.stages[stage] !== undefined
                ? null
                : { ...gate, stages: { ...gate.stages, [stage]: now } },
            ),
          );
          events.push(this.stageEvent(job, evaluation, stage));
          continue;
        }
        if (evaluation.state === "pending") {
          // Managed reviewers (S11a): ask those an open stage needs, once each; record an
          // abstention for one whose verdict is overdue.
          const work = this.reviewWork(job, policy, evaluation, decisions, now);
          if (work.overdue.length) {
            for (const name of work.overdue)
              await this.recordReview(
                job,
                name,
                abstained(
                  "no-verdict",
                  "no verdict arrived within the review's time",
                ),
              );
            continue;
          }
          if (work.request.length) {
            const names = work.request;
            const fresh = Object.fromEntries(
              names.map((n) => [
                n,
                {
                  at: now,
                  attempt: newAttemptKey(),
                  expiresAt: now + this.reviewTimeoutMs(n),
                },
              ]),
            );
            check(
              await scheduler.updateGate(
                job.id,
                "AWAITING_APPROVAL",
                (gate) =>
                  names.every((n) => gate.reviews?.[n] !== undefined)
                    ? null
                    : {
                        ...gate,
                        reviews: {
                          ...gate.reviews,
                          ...Object.fromEntries(
                            names
                              .filter((n) => gate.reviews?.[n] === undefined)
                              .map((n) => [n, fresh[n]]),
                          ),
                        },
                      },
                (_job, gate) =>
                  names
                    .filter(
                      (n) => gate.reviews?.[n]?.attempt === fresh[n]?.attempt,
                    )
                    .map((n) => ({
                      type: "review.requested",
                      data: {
                        reviewer: n,
                        obligations: work.obligations[n] ?? [],
                        expiresAt: fresh[n]?.expiresAt ?? now,
                      },
                    })),
              ),
            );
            return finish("review", { review: { reviewers: names } });
          }
          const wake = Math.min(
            evaluation.wakeAt ?? now + MAX_GATE_WAIT_SECONDS * 1000,
            ...work.deadlines,
          );
          const seconds = Math.min(
            MAX_GATE_WAIT_SECONDS,
            Math.max(1, Math.ceil((wake - now) / 1000)),
          );
          return finish("gateWait", { gate: { timeoutSeconds: seconds } });
        }
        const ending = this.gateEnding(evaluation);
        check(
          await scheduler.advance(job.id, ending.event, undefined, {
            from: "AWAITING_APPROVAL",
            outcome: ending.outcome,
          }),
        );
        const after = await this.job(job.id);
        if (after && after.status !== job.status)
          events.push(
            this.event(
              after,
              ending.type,
              `gate:${evaluation.state}`,
              `the approval gate of plan ${job.planId} on stack ${job.stack} ended: ${evaluation.state}`,
            ),
          );
        continue;
      }
      if (job.status === "AWAITING_CREDENTIALS") {
        const action = await this.credentialsAction(job, stack);
        if (action.kind === "met") {
          check(
            await scheduler.advance(
              job.id,
              { type: "credentials.met" },
              undefined,
              {
                from: "AWAITING_CREDENTIALS",
                ...(action.credentials
                  ? { credentials: action.credentials }
                  : {}),
              },
            ),
          );
          continue;
        }
        if (action.kind === "stale" || action.kind === "expired") {
          check(
            await scheduler.advance(
              job.id,
              action.kind === "stale"
                ? { type: "stale" }
                : { type: "credentials.expired" },
              undefined,
              { from: "AWAITING_CREDENTIALS", outcome: action.outcome },
            ),
          );
          continue;
        }
        if (action.kind === "wait")
          return finish("gateWait", {
            gate: { timeoutSeconds: this.waitSeconds(action.wakeAt) },
          });
        return finish(this.resting(job));
      }
      if (
        job.status === "ARMED" &&
        job.kind === "plan" &&
        job.credentials?.deadline !== undefined
      ) {
        // The plan stays armed until its credentials would no longer last minRemaining.
        const action = await this.credentialsAction(job, stack);
        if (action.kind === "expired") {
          check(
            await scheduler.advance(
              job.id,
              { type: "credentials.expired" },
              undefined,
              { from: "ARMED", outcome: action.outcome },
            ),
          );
          continue;
        }
        if (action.kind === "wait")
          return finish("gateWait", {
            gate: { timeoutSeconds: this.waitSeconds(action.wakeAt) },
          });
        return finish("done");
      }
      if (job.status === "ARMED" && job.kind === "auto") {
        check(
          await scheduler.advance(job.id, { type: "apply.queued" }, undefined, {
            from: "ARMED",
          }),
        );
        continue;
      }
      if (TERMINAL_STATUSES.has(job.status))
        events.push(this.finishedEvent(job));
      return finish(this.resting(job));
    }
    const job = await this.job(state.jobId);
    return finish(job ? this.resting(job) : "done");
  }

  private waitSeconds(wakeAt: number): number {
    const now = this.options.clock.now();
    return Math.min(
      MAX_GATE_WAIT_SECONDS,
      Math.max(1, Math.ceil((wakeAt - now) / 1000)),
    );
  }

  /**
   * What the gate does for a plan job's credential slots (S8). Waiting for credentials
   * (`AWAITING_CREDENTIALS`): `met` once every slot holds credentials of its mode and account
   * that last `minRemaining` (a stack without slots at once), `stale`, `expired` after the
   * stack's `credentials.timeout` from approval, else `wait`. Armed (`ARMED`): `expired` once the
   * slots' deadline has passed, else `wait` until it.
   */
  private async credentialsAction(
    job: JobRecord,
    stack: StackEntryView,
  ): Promise<
    | { kind: "met"; credentials?: { deadline: number; expiresAt: number } }
    | { kind: "wait"; wakeAt: number }
    | {
        kind: "stale" | "expired";
        outcome: { reason: string; message: string };
      }
    | { kind: "none" }
  > {
    const now = this.options.clock.now();
    const slots = stack.credentials.slots;
    if (job.status === "ARMED") {
      const deadline = job.credentials?.deadline;
      if (deadline === undefined) return { kind: "none" };
      if (now >= deadline)
        return {
          kind: "expired",
          outcome: {
            reason: "credentials-expired",
            message:
              "the lent credentials no longer last minRemaining; supply them again with a new plan",
          },
        };
      return { kind: "wait", wakeAt: deadline };
    }
    if (slots.length === 0) return { kind: "met" };
    const plan = job.planId
      ? await this.options.store.getPlan(job.planId)
      : null;
    if (!plan) throw new WorkflowError(`job ${job.id}'s plan is missing`);
    if (!planIsCurrent(plan, await this.options.store.getStackState(job.stack)))
      return {
        kind: "stale",
        outcome: {
          reason: "plan-stale",
          message: "another apply changed the stack",
        },
      };
    const records = new Map(
      await Promise.all(
        slots.map(async (slot) => {
          const record = await this.options.store.getCredential(
            plan.id,
            slot.id,
            now,
          );
          // A record of another mode, account or plan job (the registry changed) does not count.
          const usable =
            record &&
            record.mode === slot.mode &&
            record.accountId === slot.accountId &&
            record.planJobId === job.id
              ? record
              : null;
          return [slot.id, usable] as const;
        }),
      ),
    );
    const status = slotsStatus(slots, records, now);
    if (
      status.met &&
      status.deadline !== undefined &&
      status.expiresAt !== undefined
    )
      return {
        kind: "met",
        credentials: { deadline: status.deadline, expiresAt: status.expiresAt },
      };
    const timeoutAt =
      (job.credentials?.since ?? job.updatedAt) + stack.credentials.timeoutMs;
    if (now >= timeoutAt)
      return {
        kind: "expired",
        outcome: {
          reason: "credentials-timeout",
          message: `no credentials for slot ${status.missing.join(", ")} within the stack's credentials.timeout`,
        },
      };
    return { kind: "wait", wakeAt: timeoutAt };
  }

  private gateEnding(evaluation: ApprovalEvaluation): {
    event:
      | { type: "approval.met" }
      | { type: "approval.rejected" }
      | { type: "approval.expired" }
      | { type: "failed" };
    type: NotificationEvent["type"];
    outcome?: { reason: string; message?: string };
  } {
    switch (evaluation.state) {
      case "met":
        return { event: { type: "approval.met" }, type: "gate.approved" };
      case "rejected":
        return {
          event: { type: "approval.rejected" },
          type: "gate.rejected",
          outcome: {
            reason: "rejected",
            message: `rejected by ${evaluation.rejectedBy?.canonicalId} for obligation ${evaluation.rejectedBy?.obligation}`,
          },
        };
      case "unmeetable":
        return {
          event: { type: "approval.rejected" },
          type: "gate.rejected",
          outcome: {
            reason: "unmeetable",
            message: `obligation ${evaluation.unmeetable?.obligation} can no longer be met: ${evaluation.unmeetable?.reviewers.join(", ")} answered without approving, once per plan (a re-plan asks again)`,
          },
        };
      case "expired":
        return {
          event: { type: "approval.expired" },
          type: "gate.expired",
          outcome: {
            reason: "approval-expired",
            message: `the ${evaluation.expiredBy === "timeout" ? "approval timeout" : `${evaluation.expiredBy} timeout`} passed`,
          },
        };
      default:
        return {
          event: { type: "failed" },
          type: "gate.rejected",
          outcome: {
            reason: "approval-blocked",
            message: `the plan requires obligations the policy does not define: ${(evaluation.unknownRequired ?? []).join(", ")}`,
          },
        };
    }
  }

  private decisionEvent(
    job: JobRecord,
    decision: DecisionRecord,
  ): NotificationEvent {
    return this.event(
      job,
      "decision.recorded",
      `decision:${decision.id}`,
      `${decision.principal.canonicalId} ${decision.decision === "approve" ? "approved" : decision.decision === "reject" ? "rejected" : decision.decision === "abstain" ? "abstained on" : "withdrew"} ${decision.obligationIds.join(", ")} of plan ${decision.planId}${decision.carriedFrom ? " (carried over)" : ""}`,
      {
        obligations: [...decision.obligationIds],
        decision: {
          id: decision.id,
          decision: decision.decision,
          canonicalId: decision.principal.canonicalId,
          actor: decision.principal.actor,
          ...(decision.carriedFrom ? { carried: true } : {}),
        },
      },
    );
  }

  private stageEvent(
    job: JobRecord,
    evaluation: ApprovalEvaluation,
    stage: string,
  ): NotificationEvent {
    const obligations =
      evaluation.stages
        .find((s) => s.name === stage)
        ?.obligations.filter((o) => o.applies)
        .map((o) => o.id) ?? [];
    return this.event(
      job,
      "stage.opened",
      `stage:${stage}`,
      `stage ${stage} of plan ${job.planId} on stack ${job.stack} is open: ${obligations.join(", ")}`,
      { stage, obligations },
    );
  }

  /** Record the approvals of `carryOverFrom` that carry over, as new decision records. */
  private async linkCarriedApprovals(
    job: JobRecord,
    plan: PlanRecord,
    policy: ApprovalPolicy,
  ): Promise<void> {
    if (!job.carryOverFrom) return;
    const from = await this.options.store.getPlan(job.carryOverFrom);
    if (!from || from.stack !== job.stack) return;
    const now = this.options.clock.now();
    const carried = carriedApprovals({
      policy,
      plan,
      from,
      decisions: await this.options.store.listDecisions(from.id),
      now,
    });
    for (const entry of carried) {
      const link: DecisionRecord = {
        id: await linkId(plan.id, entry.decision.id),
        planId: plan.id,
        stack: plan.stack,
        at: now,
        decision: "approve",
        obligationIds: entry.obligationIds,
        principal: entry.decision.principal,
        planSha256: plan.sha256,
        fingerprints: Object.fromEntries(
          entry.obligationIds.map((id) => [
            id,
            plan.obligationFingerprints[id] as string,
          ]),
        ),
        ...(entry.decision.review
          ? { review: structuredClone(entry.decision.review) }
          : {}),
        carriedFrom: {
          planId: from.id,
          decisionId:
            entry.decision.carriedFrom?.decisionId ?? entry.decision.id,
          givenAt: entry.givenAt,
        },
      };
      const recorded = await this.options.scheduler.recordDecision(
        link,
        plan.version,
      );
      if (!recorded.ok && recorded.reason !== "exists")
        throw new WorkflowError(`carry-over: ${recorded.message}`);
    }
  }

  /**
   * The managed reviews the gate acts on now (S11a): `request` names reviewers to ask (an open
   * stage has an applicable obligation naming them that their carried approval does not cover,
   * they have no verdict on this plan and were never asked), `overdue` those asked whose verdict
   * is past its deadline plus {@link REVIEW_GRACE_MS}, `deadlines` when the others are (the gate's
   * wait ends at the earliest, so a missing verdict is recorded on time).
   */
  private reviewWork(
    job: JobRecord,
    policy: ApprovalPolicy,
    evaluation: ApprovalEvaluation,
    decisions: readonly DecisionRecord[],
    now: number,
  ): {
    request: string[];
    overdue: string[];
    deadlines: number[];
    obligations: Record<string, string[]>;
  } {
    const out = {
      request: [] as string[],
      overdue: [] as string[],
      deadlines: [] as number[],
      obligations: {} as Record<string, string[]>,
    };
    for (const [name] of policyManagedReviewers(policy)) {
      const needed = this.reviewObligations(name, policy, evaluation, job);
      if (needed.length === 0) continue;
      const id = managedReviewerId(name);
      if (
        decisions.some((d) => d.principal.canonicalId === id && !d.carriedFrom)
      )
        continue;
      out.obligations[name] = needed;
      const asked = job.gate?.reviews?.[name];
      if (asked === undefined) {
        out.request.push(name);
        continue;
      }
      const deadline = asked.expiresAt + REVIEW_GRACE_MS;
      if (now >= deadline) out.overdue.push(name);
      else out.deadlines.push(deadline);
    }
    return out;
  }

  private reviewObligations(
    name: string,
    policy: ApprovalPolicy,
    evaluation: ApprovalEvaluation,
    job: JobRecord,
  ): string[] {
    return reviewObligations(name, policy, evaluation, job.gate);
  }

  private reviewTimeoutMs(name: string): number {
    return Math.min(
      MAX_REVIEW_TIMEOUT_SEC * 1000,
      this.options.reviewers?.[name]?.timeoutMs ??
        MAX_REVIEW_TIMEOUT_SEC * 1000,
    );
  }

  /**
   * Review (S11a): send each reviewer in `review.reviewers` its request (the bundle, the signed
   * claims of the gate's attempt) and return; the verdict arrives later at the API. A request
   * the reviewer refuses or cannot take is recorded at once as its abstention, and the gate's
   * wait is resumed. The engine does not wait for this step, so it returns `done`; a repeated
   * invocation sends the same attempt again (the reviewer deduplicates on its key) and sends
   * nothing for a reviewer that has a decision already.
   */
  async review(state: WorkflowState): Promise<WorkflowState> {
    const job = await this.job(state.jobId);
    const done: WorkflowState = { jobId: state.jobId, next: "done" };
    if (job?.status !== "AWAITING_APPROVAL") return done;
    await Promise.all(
      (state.review?.reviewers ?? []).map(async (name) => {
        try {
          await this.reviewOne(job, name);
        } catch (error) {
          this.options.logger?.warn("managed review failed", {
            jobId: job.id,
            reviewer: name,
            class: error instanceof Error ? error.name : "unknown",
          });
        }
      }),
    );
    // Wake the gate when a refusal was recorded. A wait not stored yet sees the decision itself.
    const after = await this.job(job.id);
    const token = after?.gate?.token;
    if (after?.status === "AWAITING_APPROVAL" && token)
      try {
        await this.options.orchestrator?.resume({
          jobId: job.id,
          token,
          outcome: { reason: "review" },
        });
      } catch {
        // A used or unknown token: the gate is running already or waits with a newer one.
      }
    return done;
  }

  private async reviewOne(job: JobRecord, name: string): Promise<void> {
    const plan = job.planId
      ? await this.options.store.getPlan(job.planId)
      : null;
    const stack = this.options.stacks(job.stack);
    const attempt = job.gate?.reviews?.[name];
    if (!plan || !stack || stack.approval === "none" || !attempt) return;
    if (
      await this.options.store.getDecision(
        await reviewDecisionId(plan.id, name),
      )
    )
      return;
    const decisions = await this.options.store.listDecisions(plan.id);
    const evaluation = evaluateApproval({
      policy: stack.approval,
      plan,
      decisions,
      requester: job.requester.canonicalId,
      ...(job.gate ? { gate: job.gate } : {}),
      now: this.options.clock.now(),
    });
    const obligations = this.reviewObligations(
      name,
      stack.approval,
      evaluation,
      job,
    );
    if (obligations.length === 0) return;
    const managed = this.options.reviewers?.[name];
    const refuse = (outcome: ReviewOutcome) =>
      recordManagedReview(this.reviewDeps(), job, name, outcome);
    const apiUrl =
      typeof this.options.apiUrl === "function"
        ? this.options.apiUrl()
        : this.options.apiUrl;
    if (!managed || !apiUrl) {
      await refuse(
        abstained(
          "refused",
          managed
            ? "this runtime has no API URL for the verdict"
            : `reviewer ${name} is not configured in this runtime`,
        ),
      );
      return;
    }
    const bundle = await this.reviewBundle(
      job,
      plan,
      stack,
      evaluation,
      obligations,
      managed,
    );
    if (!bundle.ok) {
      await refuse(abstained("bundle", bundle.reason));
      return;
    }
    const text = JSON.stringify(bundle.bundle);
    const digest = await bundleDigestOf(text);
    // The digest is on the job before the reviewer can answer; a redelivery keeps the first.
    const stored = await this.options.scheduler.updateGate(
      job.id,
      "AWAITING_APPROVAL",
      (gate) => {
        const entry = gate.reviews?.[name];
        if (!entry || entry.attempt !== attempt.attempt || entry.bundleDigest)
          return null;
        return {
          ...gate,
          reviews: {
            ...gate.reviews,
            [name]: { ...entry, bundleDigest: digest },
          },
        };
      },
    );
    if (!stored.ok) return;
    const current = stored.job.gate?.reviews?.[name];
    if (current?.attempt !== attempt.attempt || current.bundleDigest !== digest)
      return;
    const result = await deliverReview(managed.reviewer, {
      claims: {
        iss: `seifert:${this.options.deploymentName ?? "seifert"}`,
        aud: managedReviewerId(name),
        planId: plan.id,
        reviewer: name,
        attemptKey: attempt.attempt,
        bundleDigest: digest,
        callbackUrl: `${apiUrl.replace(/\/+$/, "")}/v1/plans/${encodeURIComponent(plan.id)}/reviews/${name}`,
        iat: Math.floor(attempt.at / 1000),
        exp: Math.floor(attempt.expiresAt / 1000),
      },
      bundle: text,
    });
    if (!result.accepted) {
      await refuse(abstained(result.reason, result.detail));
      return;
    }
    const now = this.options.clock.now();
    await this.options.scheduler.updateGate(
      job.id,
      "AWAITING_APPROVAL",
      (gate) => {
        const entry = gate.reviews?.[name];
        if (!entry || entry.attempt !== attempt.attempt || entry.sentAt)
          return null;
        return {
          ...gate,
          reviews: { ...gate.reviews, [name]: { ...entry, sentAt: now } },
        };
      },
      () => [{ type: "review.sent", data: { reviewer: name } }],
    );
  }

  private reviewDeps() {
    return {
      store: this.options.store,
      scheduler: this.options.scheduler,
      clock: this.options.clock,
      stacks: this.options.stacks,
    };
  }

  private async reviewBundle(
    job: JobRecord,
    plan: PlanRecord,
    stack: StackEntryView,
    evaluation: ApprovalEvaluation,
    obligations: string[],
    managed: ManagedReviewer,
  ): Promise<
    | { ok: true; bundle: ReturnType<typeof buildReviewBundle> }
    | { ok: false; reason: string }
  > {
    if (!this.options.blob)
      return { ok: false, reason: "no blob store for the plan JSON" };
    const object = await this.options.blob.get(
      planBlobKey(plan.id, "plan.json"),
      {
        maxBytes: MAX_REVIEW_PLAN_JSON_BYTES,
      },
    );
    if (!object) return { ok: false, reason: "the plan has no plan JSON" };
    let parsed: ReturnType<typeof parsePlan>;
    try {
      parsed = parsePlan(JSON.parse(await new Response(object.body).text()));
    } catch {
      return { ok: false, reason: "the plan JSON is not JSON" };
    }
    if (!parsed.ok)
      return { ok: false, reason: "the plan JSON does not parse" };
    const records = await this.options.store.readRunnerRecords(job.id);
    const report = records.reports.plan?.report as
      | {
          checks?: { path: string; passed: boolean; message: string }[];
          plan?: { exclusion?: { excluded?: unknown[] } };
        }
      | undefined;
    const checks = Array.isArray(report?.checks)
      ? report.checks.filter(
          (c) =>
            c && typeof c.path === "string" && typeof c.message === "string",
        )
      : [];
    const excluded = Array.isArray(report?.plan?.exclusion?.excluded)
      ? (report.plan.exclusion.excluded as never[])
      : [];
    const stages = new Map(
      evaluation.stages.flatMap((st) =>
        st.obligations.map((o) => [o.id, st.name]),
      ),
    );
    const { tier, destructive } = planTier(
      stack.approval as ApprovalPolicy,
      plan.summary,
    );
    const source = plan.source ?? job.source;
    return {
      ok: true,
      bundle: buildReviewBundle({
        plan: {
          id: plan.id,
          stack: plan.stack,
          sha256: plan.sha256,
          ...(plan.sha ? { sourceVersion: plan.sha } : {}),
          summary: plan.summary,
          ...(plan.obligationChanges
            ? { obligationChanges: plan.obligationChanges }
            : {}),
        },
        planJson: parsed.plan,
        tier,
        destructive,
        stack: {
          target: {
            accountId: stack.target.accountId,
            region: stack.target.region,
          },
          source:
            source?.kind === "github"
              ? { kind: "github", repo: source.repo, path: source.path }
              : { kind: source?.kind ?? stack.source.kind },
        },
        obligations: obligations.map((o) => ({
          id: o,
          stage: stages.get(o) ?? "",
        })),
        request: {
          requester: job.requester.canonicalId,
          ...(source?.kind === "github" && source.ref
            ? { ref: source.ref }
            : {}),
          ...(job.variables ? { variables: job.variables } : {}),
          ...(job.tags ? { tags: job.tags } : {}),
        },
        checks,
        excludedChanges: excluded,
        ...(managed.maxBundleBytes ? { maxBytes: managed.maxBundleBytes } : {}),
      }),
    };
  }

  /** Record a managed reviewer's outcome as its decision on the plan (see `managed-review.ts`). */
  private async recordReview(
    job: JobRecord,
    name: string,
    outcome: ReviewOutcome,
  ): Promise<void> {
    await recordManagedReview(this.reviewDeps(), job, name, outcome);
  }

  /**
   * GateWait: store the task token the engine waits on, so the API can resume it, then make sure
   * nothing was missed while it was not stored yet: a decision the gate has not seen, or a result
   * the gate would act on now, resumes the wait at once.
   */
  async gateWait(
    state: WorkflowState,
    context: StepContext,
  ): Promise<WorkflowState> {
    const token = context.taskToken;
    if (!token) throw new WorkflowError("GateWait needs a task token");
    const stored = await this.options.scheduler.updateGate(
      state.jobId,
      ["AWAITING_APPROVAL", "AWAITING_CREDENTIALS", "ARMED"],
      (gate) => ({ ...gate, token }),
    );
    const resume = async (reason: string) => {
      try {
        await this.options.orchestrator?.resume({
          jobId: state.jobId,
          token,
          outcome: { reason },
        });
      } catch (error) {
        this.options.logger?.warn("gate self-resume failed", {
          jobId: state.jobId,
          class: error instanceof Error ? error.name : "unknown",
        });
      }
    };
    if (!stored.ok) {
      await resume("job-changed");
      return state;
    }
    const job = stored.job;
    const stack = this.options.stacks(job.stack);
    if (stack && job.status !== "AWAITING_APPROVAL") {
      // Credential slots: resume when the gate would act now (a supply landed before the token).
      const action = await this.credentialsAction(job, stack);
      if (action.kind !== "wait") await resume("credentials");
      return state;
    }
    const plan = job.planId
      ? await this.options.store.getPlan(job.planId)
      : null;
    if (!stack || stack.approval === "none" || !plan) {
      await resume("changed");
      return state;
    }
    const decisions = await this.options.store.listDecisions(plan.id);
    const seen = new Set(state.announced ?? []);
    if (decisions.some((d) => !seen.has(d.id))) {
      await resume("decision");
      return state;
    }
    const evaluation = evaluateApproval({
      policy: stack.approval,
      plan,
      decisions,
      requester: job.requester.canonicalId,
      ...(job.gate ? { gate: job.gate } : {}),
      now: this.options.clock.now(),
    });
    if (evaluation.state !== "pending" || evaluation.openNext)
      await resume("decided");
    return state;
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
  return workflow.step(
    parsed.data.step,
    parsed.data.state,
    parsed.data.taskToken ? { taskToken: parsed.data.taskToken } : {},
  );
}
