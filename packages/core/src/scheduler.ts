/**
 * The scheduler (ARCHITECTURE.md, "Jobs, queueing and concurrency"): submission, the per-stack
 * FIFO queue, the stack lease with fencing, staleness after an apply, lost locks
 * (`NEEDS_ATTENTION`) and the force-unlock job. It is pure over the `Store` port and an injected
 * clock and ID source, so every adapter gets the same behaviour and the contract suite can drive
 * it with a virtual clock.
 *
 * Every step reads, computes the next records with `job-state.ts`, and writes them with one
 * `Store.transact`. A conflicting concurrent write makes the transaction fail; the step then reads
 * again, up to `maxAttempts` times, and reports `contended` rather than waiting. Waiting (the
 * `WaitForLease` loop, retries after contention) belongs to the job workflow (`workflow.ts`).
 */
import type { ApprovalPolicy } from "./approval-policy.js";
import { evaluateApproval } from "./approvals.js";
import {
  type CredentialSlot,
  credentialTimeoutMs,
  slotsStatus,
} from "./credential-slots.js";
import {
  FENCED_EVENTS,
  type JobEvent,
  type JobStatus,
  LEASED_STATUSES,
  newJob,
  TERMINAL_STATUSES,
  transition,
} from "./job-state.js";
import type { Clock, IdGenerator } from "./ports.js";
import {
  GENERATOR_TOOLS,
  type GeneratorRecord,
  type PinnedSource,
  pinnedVersion,
  type Source,
  SourceError,
  type SourceRequest,
  type StackSource,
  TREE_DIGEST,
} from "./sources.js";
import type {
  PlansMode,
  RegistryIssue,
  VariableDeclaration,
} from "./stack-registry.js";
import {
  DEFAULT_BACKSTOP_MARGIN_MS,
  validateJobVariables,
} from "./stack-registry.js";
import {
  type Attention,
  type AuditEvent,
  type CredentialRecord,
  type DecisionRecord,
  type DropCodeRecord,
  type GateRecord,
  type JobRecord,
  type JsonValue,
  type LeaseRecord,
  type PlanRecord,
  type PrincipalSnapshot,
  queueKey,
  RECORD_ID,
  type StackState,
  type Store,
  type StoreOp,
  SYSTEM_PRINCIPAL,
} from "./store.js";

/** What the scheduler reads from a stack's registry entry (`StackEntryView` satisfies it). */
export interface SchedulerStack {
  name: string;
  plans: PlansMode;
  maxTimeoutMs: number;
  queueTimeoutMs: number;
  /** Overrides the scheduler's `backstopMarginMs` for this stack. */
  backstopMarginMs?: number;
  variables: Readonly<Record<string, VariableDeclaration>>;
  /**
   * The stack's source. With one, plan and auto jobs are pinned through the `Source` port at
   * submission; without one (scheduler tests only), the request's `sha` is taken as given.
   */
  source?: StackSource;
  preconditions?: {
    allowedRefs?: readonly string[];
    /** Tag keys every job of the stack must carry (`SubmitRequest.tags`). */
    requiredJobTags?: readonly string[];
  };
  /**
   * The stack's approval setting. With a policy, an apply is accepted only while the approvals of
   * its plan still hold (none withdrawn or past `approvalTtl`), on top of the plan job being
   * `ARMED`.
   */
  approval?: "none" | ApprovalPolicy;
  /**
   * The stack's credential slots (S8). An apply of a stack with slots is accepted only while
   * every slot holds credentials that last `minRemaining`, and waits for the lease only until
   * the first slot's deadline.
   */
  credentials?: { slots: readonly CredentialSlot[] };
}

export interface SchedulerOptions {
  store: Store;
  clock: Clock;
  ids: IdGenerator;
  /**
   * Added to a phase's hard deadline to give the lease's `expiresAt`: the time the backstop
   * (Step Functions `TimeoutSeconds`, the executor's own limit) needs to stop the executor.
   * Default 10 minutes; a stack's `backstopMarginMs` overrides it. Platforms set it from the
   * deployment config.
   */
  backstopMarginMs?: number;
  /** Reads and writes per step before it reports `contended`. Default 16. */
  maxAttempts?: number;
  /** The deployment's `Source` ports by `sources` key, for `submit` to pin sources. */
  sources?: Readonly<Record<string, Source>>;
  /**
   * The credential slot IDs of a stack (the registry's), so the plan's credential records can be
   * deleted when it is done with them (staleness, completion, rejection, withdrawal,
   * cancellation). Platforms always pass it; without it nothing is deleted before the records'
   * TTL (scheduler tests only).
   */
  credentialSlots?: (stack: string) => readonly string[];
}

export interface SubmitRequest {
  stack: SchedulerStack;
  kind: "plan" | "apply" | "auto";
  requester: PrincipalSnapshot;
  /** `effectiveTimeout` in milliseconds, at most the stack's `maxTimeout`. */
  timeoutMs: number;
  /**
   * For a stack with a source: the commit (GitHub, with `ref`) to pin. For a stack without one
   * (scheduler tests only): the version as given.
   */
  sha?: string;
  /** For a GitHub source: the ref to resolve (`refs/heads/<branch>`, `refs/tags/<tag>`). */
  ref?: string;
  /** For an S3 source: the archive's version, else its current one. */
  versionId?: string;
  /** The request's own `allowedRefs`, which may only narrow the stack's (checked in `resolveSource`). */
  allowedRefs?: readonly string[];
  /** For an apply: the plan to apply. */
  planId?: string;
  variables?: Record<string, JsonValue>;
  /**
   * The job's ID, when the caller derives it (from an idempotency key); a job of that ID that
   * already exists is returned as `exists` and nothing is written.
   */
  jobId?: string;
  /** Recorded on the job, so a replay with the same key can be told from a different request. */
  idempotency?: { key: string; request: string };
  /** For a plan or auto job: an earlier plan of the stack whose approvals may carry over. */
  carryOverFrom?: string;
  /** The job's tags (a change ticket, say); the stack's `requiredJobTags` must all be set. */
  tags?: Record<string, string>;
  /**
   * A last check of the pinned source before anything is written (the API's
   * `requireSourceShaClaim`): a message refuses the submission as `not-allowed`.
   */
  acceptSource?: (pinned: {
    sha?: string;
    source?: PinnedSource;
  }) => string | undefined;
}

export type Refusal<R extends string> = {
  ok: false;
  reason: R;
  message: string;
  issues?: RegistryIssue[];
};

export type SubmitOutcome =
  | { ok: true; job: JobRecord; replaced: string[] }
  | { ok: false; reason: "exists"; message: string; job: JobRecord }
  | Refusal<
      | "not-allowed"
      | "invalid"
      | "needs-attention"
      | "plan-not-current"
      | "plan-not-armed"
      | "plan-not-approved"
      | "credentials-missing"
      | "source"
      | "contended"
    >;

export type AcquireOutcome =
  | { outcome: "acquired"; job: JobRecord }
  | {
      outcome: "waiting";
      reason: "not-head" | "held" | "needs-attention" | "contended";
      job: JobRecord;
    }
  | { outcome: "timed-out"; job: JobRecord }
  | { outcome: "stale"; job: JobRecord }
  | { outcome: "credentials-expired"; job: JobRecord }
  | { outcome: "cancelled"; job: JobRecord }
  | { outcome: "not-waiting"; job: JobRecord }
  | { outcome: "missing" };

export type StepOutcome =
  | { ok: true; job: JobRecord }
  | Refusal<
      | "missing"
      | "conflict"
      | "terminal"
      | "invalid"
      | "fenced"
      | "leased"
      | "contended"
    >;

/** What a finished plan phase records (the runner's `PlanRecord`). */
export interface PlanResult {
  sha256: string;
  jsonSha256: string;
  fingerprint: string;
  obligationFingerprints: Record<string, string>;
  summary?: JsonValue;
  /** The tree digest of the fetched source (`treeDigest`); required when the job has a source. */
  sourceDigest?: string;
  /** The generator step, when the stack has one. */
  generator?: GeneratorRecord;
  /** The changing instances each obligation's scope matched. */
  obligationChanges?: Record<string, string[]>;
  /** Obligations the plan requires by id (providers, provisioner exceptions). */
  requiredObligations?: string[];
  /** The scopes the runner fingerprinted (the job's `run.obligations`). */
  obligationScopes?: { id: string; scope: JsonValue }[];
}

export interface FinishExtras {
  /** For `plan.completed`. */
  plan?: PlanResult;
  /** What the runner reported about the state lock (or, with no report, what the orchestrator assumes). */
  lock?: { mayBeHeld: boolean; id?: string };
  outcome?: { reason: string; message?: string };
}

export type FinishEvent = Extract<
  JobEvent,
  {
    type:
      | "plan.completed"
      | "plan.noApplicableChanges"
      | "apply.completed"
      | "precondition.failed"
      | "failed"
      | "timed.out"
      | "cancelled";
  }
>;

export type AdvanceEvent = Extract<
  JobEvent,
  {
    type:
      | "gate.opened"
      | "approval.met"
      | "approval.rejected"
      | "approval.expired"
      | "credentials.met"
      | "credentials.expired"
      | "stale"
      | "apply.queued"
      | "cancelled"
      | "failed";
  }
>;

export type UnlockOutcome =
  | { ok: true; job: JobRecord }
  | Refusal<"not-needed" | "unlock-pending" | "contended">;

const WAITING: ReadonlySet<JobStatus> = new Set(["QUEUED", "WAITING_LEASE"]);
const GATED: ReadonlySet<JobStatus> = new Set([
  "PLANNED",
  "AWAITING_APPROVAL",
  "AWAITING_CREDENTIALS",
  "ARMED",
]);
/** Real fencing tokens start at 1; a `parallel` plan takes no lease and carries 0. */
export const UNLEASED_FENCING_TOKEN = 0;
/** Queue entries a plan looks at when going past applies blocked by attention. */
const QUEUE_SCAN_LIMIT = 100;

function backstopMargin(
  stack: Pick<SchedulerStack, "backstopMarginMs">,
): Pick<JobRecord, "backstopMarginMs"> {
  return stack.backstopMarginMs === undefined
    ? {}
    : { backstopMarginMs: stack.backstopMarginMs };
}

/** Whether the job's current phase takes the stack lease. */
export function takesLease(job: Pick<JobRecord, "phase" | "plans">): boolean {
  return !(job.phase === "plan" && job.plans === "parallel");
}

/** A plan can still be applied: valid, and computed at the stack's current apply generation. */
export function planIsCurrent(
  plan: PlanRecord | null,
  state: StackState | null,
): boolean {
  return (
    plan !== null &&
    plan.state === "valid" &&
    plan.generation === (state?.generation ?? 0)
  );
}

function positionOf(key: string): number {
  return Number(key.slice(0, 15));
}

/** The plan record's source fields from a finished plan phase, checked. */
function recordedSource(
  job: JobRecord,
  sourceDigest: string | undefined,
  generator: GeneratorRecord | undefined,
):
  | { ok: true; fields: Pick<PlanRecord, "source" | "generator"> }
  | Refusal<"invalid"> {
  const invalid = (message: string) => ({
    ok: false as const,
    reason: "invalid" as const,
    message,
  });
  const fields: Pick<PlanRecord, "source" | "generator"> = {};
  if (job.source) {
    if (sourceDigest === undefined || !TREE_DIGEST.test(sourceDigest))
      return invalid("plan.completed records the source's tree digest");
    if (job.source.digest !== undefined && job.source.digest !== sourceDigest)
      return invalid("the plan's source digest differs from the job's");
    fields.source = { ...job.source, digest: sourceDigest };
  } else if (sourceDigest !== undefined)
    return invalid("the job has no pinned source to record a digest for");
  if (generator) {
    if (
      !(GENERATOR_TOOLS as readonly string[]).includes(generator.tool) ||
      !TREE_DIGEST.test(generator.digest) ||
      !generator.version
    )
      return invalid("plan.completed records a malformed generator step");
    fields.generator = generator;
  }
  return { ok: true, fields };
}

/** Job tag keys and values: short, printable, never prototype keys. */
export const JOB_TAG_KEY = /^[a-z][a-z0-9_.-]{0,63}$/;
const JOB_TAG_VALUE = /^[^\p{Cc}]{1,256}$/u;
const MAX_JOB_TAGS = 16;

/**
 * Required job tags (ARCHITECTURE.md, "Preconditions and safety checks", decided in S7): a key in
 * the stack's `preconditions.requiredJobTags` must be set in the job's `tags`, with a non-empty
 * value. Issues are at `tags.<key>`; malformed tags are refused too.
 */
export function jobTagIssues(
  required: readonly string[] | undefined,
  tags: Readonly<Record<string, unknown>> | undefined,
): RegistryIssue[] {
  const issues: RegistryIssue[] = [];
  const given = tags ?? {};
  if (Object.keys(given).length > MAX_JOB_TAGS)
    issues.push({ path: "tags", message: `at most ${MAX_JOB_TAGS} tags` });
  for (const [key, value] of Object.entries(given))
    if (
      !JOB_TAG_KEY.test(key) ||
      ["__proto__", "constructor", "prototype"].includes(key)
    )
      issues.push({ path: `tags.${key}`, message: "not a tag key" });
    else if (typeof value !== "string" || !JOB_TAG_VALUE.test(value))
      issues.push({
        path: `tags.${key}`,
        message: "a tag value is 1 to 256 printable characters",
      });
  for (const key of required ?? [])
    if (!Object.hasOwn(given, key))
      issues.push({
        path: `tags.${key}`,
        message:
          "the stack requires this job tag (preconditions.requiredJobTags)",
      });
  return issues;
}

export class Scheduler {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly margin: number;
  private readonly attempts: number;
  private readonly sources: Readonly<Record<string, Source>>;
  private readonly credentialSlots: (stack: string) => readonly string[];

  constructor(options: SchedulerOptions) {
    this.store = options.store;
    this.credentialSlots = options.credentialSlots ?? (() => []);
    this.sources = options.sources ?? {};
    this.clock = options.clock;
    this.ids = options.ids;
    this.margin = options.backstopMarginMs ?? DEFAULT_BACKSTOP_MARGIN_MS;
    this.attempts = options.maxAttempts ?? 16;
    if (!Number.isSafeInteger(this.margin) || this.margin < 0)
      throw new RangeError("backstopMarginMs must be a non-negative integer");
  }

  private audit(
    stack: string,
    type: string,
    fields: Partial<Pick<AuditEvent, "jobId" | "planId" | "data">> & {
      principal?: PrincipalSnapshot;
    } = {},
  ): StoreOp {
    const { principal, ...rest } = fields;
    return {
      op: "putAudit",
      event: {
        stack,
        at: this.clock.now(),
        id: this.ids.next(),
        type,
        principal: principal ?? SYSTEM_PRINCIPAL,
        ...rest,
      },
    };
  }

  /**
   * Deleting a plan's credential records (ARCHITECTURE.md, "Storage": on completion, rejection,
   * withdrawal, staleness or cancellation). Unconditional and idempotent, in the transaction of
   * the event that ends their use. `only` keeps the slots of one supplier (a withdrawal).
   */
  private credentialDeletes(
    stack: string,
    planId: string | undefined,
    only?: ReadonlySet<string>,
  ): StoreOp[] {
    if (!planId) return [];
    return this.credentialSlots(stack)
      .filter((slot) => !only || only.has(slot))
      .map((slot) => ({ op: "deleteCredential" as const, planId, slot }));
  }

  /** Apply a job event to a stored job; the record's `version` and `status` come from it. */
  private step(
    job: JobRecord,
    event: JobEvent,
    patch: Partial<JobRecord> = {},
  ):
    | { ok: true; next: JobRecord; op: StoreOp }
    | Refusal<"conflict" | "terminal" | "invalid" | "fenced"> {
    const result = transition(job, job, event);
    if (!result.ok) return result;
    // `result.job` is the whole record with the new status, version, phase and token.
    const next: JobRecord = {
      ...(result.job as JobRecord),
      ...patch,
      updatedAt: this.clock.now(),
    };
    for (const key of Object.keys(patch) as (keyof JobRecord)[])
      if (patch[key] === undefined) delete next[key];
    return {
      ok: true,
      next,
      op: {
        op: "updateJob",
        job: next,
        expected: { status: job.status, version: job.version },
      },
    };
  }

  /**
   * Pin a plan or auto job's source through the stack's `Source` port (ARCHITECTURE.md,
   * "Sources"). The stack's `allowedRefs` and the request's (which may only narrow them) both apply.
   */
  private async resolveSource(
    stack: SchedulerStack,
    source: StackSource,
    request: SubmitRequest,
  ): Promise<
    { ok: true; pinned: PinnedSource } | Refusal<"invalid" | "source">
  > {
    const port = Object.hasOwn(this.sources, source.type)
      ? this.sources[source.type]
      : undefined;
    if (!port || port.kind !== source.kind)
      return {
        ok: false,
        reason: "invalid",
        message: `stack ${stack.name}'s source type ${source.type} has no ${source.kind} source configured`,
        issues: [
          { path: "source.type", message: `no ${source.kind} source port` },
        ],
      };
    const stackRefs = stack.preconditions?.allowedRefs;
    const requestRefs = request.allowedRefs;
    if (stackRefs && requestRefs?.some((ref) => !stackRefs.includes(ref)))
      return {
        ok: false,
        reason: "invalid",
        message: "the request's allowedRefs may only narrow the stack's",
        issues: [
          {
            path: "preconditions.allowedRefs",
            message: "may only narrow the stack's list",
          },
        ],
      };
    const allowedRefs = requestRefs ?? stackRefs;
    const sourceRequest: SourceRequest = {
      ...(request.ref === undefined ? {} : { ref: request.ref }),
      ...(request.sha === undefined ? {} : { sha: request.sha }),
      ...(request.versionId === undefined
        ? {}
        : { versionId: request.versionId }),
    };
    try {
      const pinned = await port.resolve(
        source,
        sourceRequest,
        allowedRefs ? { allowedRefs } : {},
      );
      return { ok: true, pinned };
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      return {
        ok: false,
        reason: "source",
        message: `${error.path}: ${error.message}`,
        issues: [
          { path: error.path, message: `${error.code}: ${error.message}` },
        ],
      };
    }
  }

  /** Submit a plan, apply or auto job (ARCHITECTURE.md, "Jobs, queueing and concurrency"). */
  async submit(request: SubmitRequest): Promise<SubmitOutcome> {
    const { stack, kind } = request;
    const issues = validateJobVariables(stack.variables, request.variables);
    if (
      !Number.isSafeInteger(request.timeoutMs) ||
      request.timeoutMs <= 0 ||
      request.timeoutMs > stack.maxTimeoutMs
    )
      issues.push({
        path: "timeout",
        message: `must be a positive number of milliseconds within the stack's maxTimeout (${stack.maxTimeoutMs})`,
      });
    if (kind === "apply" && request.planId === undefined)
      issues.push({ path: "planId", message: "an apply names its plan" });
    if (kind !== "apply" && request.planId !== undefined)
      issues.push({ path: "planId", message: "only an apply names a plan" });
    issues.push(
      ...jobTagIssues(stack.preconditions?.requiredJobTags, request.tags),
    );
    if (stack.source && kind === "apply")
      for (const field of ["ref", "sha", "versionId"] as const)
        if (request[field] !== undefined)
          issues.push({
            path: field,
            message: "an apply reuses its plan's pinned source",
          });
    if (issues.length)
      return {
        ok: false,
        reason: "invalid",
        message: issues.map((i) => `${i.path}: ${i.message}`).join("; "),
        issues,
      };
    let pinned: PinnedSource | undefined;
    if (stack.source && kind !== "apply") {
      const resolved = await this.resolveSource(stack, stack.source, request);
      if (!resolved.ok) return resolved;
      pinned = resolved.pinned;
    }
    if (request.jobId !== undefined && !RECORD_ID.test(request.jobId))
      return {
        ok: false,
        reason: "invalid",
        message: "jobId is not a record id",
      };
    if (request.carryOverFrom !== undefined) {
      const from = RECORD_ID.test(request.carryOverFrom)
        ? await this.store.getPlan(request.carryOverFrom)
        : null;
      if (kind === "apply" || !from || from.stack !== stack.name)
        return {
          ok: false,
          reason: "invalid",
          message:
            "carryOverFrom names a plan of the stack, for a plan or auto job",
          issues: [
            {
              path: "carryOverFrom",
              message: `not a plan of stack ${stack.name}`,
            },
          ],
        };
    }
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const now = this.clock.now();
      const id = request.jobId ?? this.ids.next();
      if (request.jobId !== undefined) {
        const existing = await this.store.getJob(request.jobId);
        if (existing)
          return {
            ok: false,
            reason: "exists",
            message: `job ${existing.id} exists`,
            job: existing,
          };
      }
      const state = await this.store.getStackState(stack.name);
      const ops: StoreOp[] = [];
      let sha = pinned ? pinnedVersion(pinned) : request.sha;
      let source = pinned;
      let credentials: JobRecord["credentials"];
      if (kind !== "plan") {
        if (state?.attention)
          return {
            ok: false,
            reason: "needs-attention",
            message: `stack ${stack.name} needs attention (${state.attention.reason}); applies are blocked until it is unlocked`,
          };
        ops.push({
          op: "checkState",
          stack: stack.name,
          version: state?.version ?? 0,
        });
      }
      if (kind === "apply") {
        const plan = await this.store.getPlan(request.planId as string);
        if (!plan || plan.stack !== stack.name || !planIsCurrent(plan, state))
          return {
            ok: false,
            reason: "plan-not-current",
            message: `plan ${request.planId} is not a current plan of stack ${stack.name}`,
          };
        const planJob = await this.store.getJob(plan.jobId);
        // The gate armed the plan job, and its approvals still hold now (a withdrawal or
        // `approvalTtl` may have ended them since).
        if (planJob?.kind !== "plan" || planJob.status !== "ARMED")
          return {
            ok: false,
            reason: "plan-not-armed",
            message: `plan ${plan.id} is not armed for an apply`,
          };
        if (stack.approval !== undefined && stack.approval !== "none") {
          const evaluation = evaluateApproval({
            policy: stack.approval,
            plan,
            decisions: await this.store.listDecisions(plan.id),
            requester: planJob.requester.canonicalId,
            ...(planJob.gate ? { gate: planJob.gate } : {}),
            now,
          });
          if (evaluation.state !== "met")
            return {
              ok: false,
              reason: "plan-not-approved",
              message: `plan ${plan.id}'s approvals no longer hold (${evaluation.state}${evaluation.humanRequired ? ", a human approval is required" : ""})`,
            };
        }
        if (stack.credentials?.slots.length) {
          const records = new Map(
            await Promise.all(
              stack.credentials.slots.map(
                async (slot) =>
                  [
                    slot.id,
                    await this.store.getCredential(plan.id, slot.id, now),
                  ] as const,
              ),
            ),
          );
          const status = slotsStatus(stack.credentials.slots, records, now);
          if (
            !status.met ||
            status.expiresAt === undefined ||
            status.deadline === undefined
          )
            return {
              ok: false,
              reason: "credentials-missing",
              message: `plan ${plan.id}'s credential slots are not filled with credentials that last their minRemaining: ${status.missing.join(", ")}`,
            };
          credentials = {
            deadline: status.deadline,
            expiresAt: status.expiresAt,
          };
        }
        if (sha !== undefined && plan.sha !== undefined && sha !== plan.sha)
          return {
            ok: false,
            reason: "invalid",
            message: "an apply reuses its plan's pinned source",
          };
        sha = plan.sha;
        if (stack.source) {
          // The runner checks the apply's tree against the digest its plan job recorded.
          if (!plan.source?.digest)
            return {
              ok: false,
              reason: "invalid",
              message: `plan ${plan.id} records no pinned source with a tree digest`,
            };
          source = plan.source;
        }
        ops.push({ op: "checkPlan", planId: plan.id, version: plan.version });
      }
      const refused = request.acceptSource?.({
        ...(sha === undefined ? {} : { sha }),
        ...(source === undefined ? {} : { source }),
      });
      if (refused !== undefined)
        return { ok: false, reason: "not-allowed", message: refused };
      const job: JobRecord = {
        ...newJob(id, kind),
        stack: stack.name,
        submittedAt: now,
        updatedAt: now,
        queuedAt: now,
        requester: request.requester,
        plans: stack.plans,
        timeoutMs: request.timeoutMs,
        queueTimeoutMs: stack.queueTimeoutMs,
        ...backstopMargin(stack),
        ...(sha === undefined ? {} : { sha }),
        ...(source === undefined ? {} : { source }),
        planId: kind === "apply" ? (request.planId as string) : this.ids.next(),
        ...(request.variables ? { variables: request.variables } : {}),
        ...(request.idempotency ? { idempotency: request.idempotency } : {}),
        ...(request.carryOverFrom
          ? { carryOverFrom: request.carryOverFrom }
          : {}),
        ...(request.tags && Object.keys(request.tags).length
          ? { tags: { ...request.tags } }
          : {}),
        ...(credentials ? { credentials } : {}),
      };
      const replaced: string[] = [];
      let position = now;
      if (takesLease(job)) {
        if (kind === "plan" && stack.plans === "coalesce" && sha !== undefined)
          for (const entry of await this.store.listQueue(stack.name)) {
            if (entry.kind !== "plan" || entry.sha !== sha) continue;
            const older = await this.store.getJob(entry.jobId);
            if (!older || !WAITING.has(older.status)) continue;
            const cancelled = this.step(
              older,
              { type: "cancelled" },
              {
                replacedBy: id,
                queueKey: undefined,
                outcome: {
                  reason: "coalesced",
                  message: `replaced by the newer plan ${id} for the same source`,
                },
              },
            );
            if (!cancelled.ok) continue;
            ops.push(
              cancelled.op,
              { op: "dequeue", stack: stack.name, key: entry.key },
              this.audit(stack.name, "job.coalesced", {
                jobId: older.id,
                data: { replacedBy: id },
              }),
            );
            replaced.push(older.id);
            position = Math.min(position, positionOf(entry.key));
          }
        job.queueKey = queueKey(position, id);
        ops.push({
          op: "enqueue",
          entry: {
            stack: stack.name,
            key: job.queueKey,
            jobId: id,
            kind,
            phase: job.phase,
            ...(sha === undefined ? {} : { sha }),
            enqueuedAt: now,
          },
        });
      }
      ops.unshift({ op: "putJob", job });
      ops.push(
        this.audit(stack.name, "job.submitted", {
          jobId: id,
          planId: job.planId,
          principal: request.requester,
          data: { kind, ...(job.tags ? { tags: job.tags } : {}) },
        }),
      );
      const result = await this.store.transact(ops);
      if (result.ok) return { ok: true, job, replaced };
    }
    return {
      ok: false,
      reason: "contended",
      message: `stack ${stack.name} is contended; retry the submission`,
    };
  }

  /**
   * The `WaitForLease` step: move a waiting job towards the lease. Only the head of the stack's
   * queue may take it, by one conditional write (`takeLease`) in a transaction with the job's
   * `lease.acquired` transition and its dequeue. A `parallel` plan takes no lease.
   */
  async acquire(jobId: string): Promise<AcquireOutcome> {
    let last: JobRecord | undefined;
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const job = await this.store.getJob(jobId);
      if (!job) return { outcome: "missing" };
      last = job;
      if (LEASED_STATUSES.has(job.status)) return { outcome: "acquired", job };
      if (!WAITING.has(job.status)) return { outcome: "not-waiting", job };
      const now = this.clock.now();
      if (job.status === "QUEUED") {
        const waiting = this.step(job, { type: "lease.wait" });
        if (waiting.ok) await this.store.transact([waiting.op]);
        continue;
      }
      if (now > job.queuedAt + job.queueTimeoutMs) {
        const timedOut = await this.endWaiting(
          job,
          { type: "timed.out" },
          {
            reason: "queue-timeout",
            message: `waited longer than the queue timeout (${job.queueTimeoutMs} ms) for the lease`,
          },
        );
        if (timedOut) return { outcome: "timed-out", job: timedOut };
        continue;
      }
      // Armed applies wait for the lease only until their credentials' deadline.
      if (
        job.phase === "apply" &&
        job.credentials?.expiresAt !== undefined &&
        (now > (job.credentials.deadline ?? job.credentials.expiresAt) ||
          credentialTimeoutMs(job.credentials.expiresAt, now) <= 0)
      ) {
        const expiredCredentials = await this.endWaiting(
          job,
          { type: "credentials.expired" },
          {
            reason: "credentials-expired",
            message:
              "the lent credentials would not last minRemaining by the time the lease was free",
          },
        );
        if (expiredCredentials)
          return { outcome: "credentials-expired", job: expiredCredentials };
        continue;
      }
      const state = await this.store.getStackState(job.stack);
      if (!takesLease(job)) {
        const started = this.step(
          job,
          { type: "lease.acquired", fencingToken: UNLEASED_FENCING_TOKEN },
          { deadline: now + job.timeoutMs, generation: state?.generation ?? 0 },
        );
        if (!started.ok) return { outcome: "not-waiting", job };
        if ((await this.store.transact([started.op])).ok)
          return { outcome: "acquired", job: started.next };
        continue;
      }
      const skipped = await this.skippedAhead(job, state);
      if (skipped === undefined)
        return { outcome: "waiting", reason: "not-head", job };
      const lease = await this.store.getLease(job.stack);
      const holder = lease?.holder;
      if (holder && holder.expiresAt >= now)
        return { outcome: "waiting", reason: "held", job };
      const expired = holder !== undefined;
      const ops: StoreOp[] = [];
      if (job.kind === "unlock") {
        if (
          !state?.attention ||
          state.attention.id !== job.unlock?.attentionId
        ) {
          const ended = await this.endWaiting(
            job,
            { type: "cancelled" },
            {
              reason: "attention-cleared",
              message: "the attention this job was to clear is gone",
            },
          );
          if (ended) return { outcome: "cancelled", job: ended };
          continue;
        }
        ops.push({
          op: "checkState",
          stack: job.stack,
          version: state.version,
        });
      } else if (job.phase === "apply") {
        if (state?.attention)
          return { outcome: "waiting", reason: "needs-attention", job };
        if (expired && lease) {
          // The previous holder never released the lease: its runner may have left the state lock
          // held. Mark the stack and let the apply wait for the force-unlock.
          await this.store.transact([
            {
              op: "reapLease",
              stack: job.stack,
              fencingToken: lease.fencingToken,
              now,
            },
            this.attention(job.stack, state, {
              reason: "lease-expired",
              jobId: holder.jobId,
            }),
            this.audit(job.stack, "stack.needsAttention", {
              jobId: holder.jobId,
              data: {
                reason: "lease-expired",
                fencingToken: lease.fencingToken,
              },
            }),
          ]);
          continue;
        }
        const plan = job.planId ? await this.store.getPlan(job.planId) : null;
        if (!planIsCurrent(plan, state)) {
          const stale = await this.endWaiting(
            job,
            { type: "stale" },
            {
              reason: "plan-stale",
              message: `plan ${job.planId} is no longer current`,
            },
          );
          if (stale) return { outcome: "stale", job: stale };
          continue;
        }
        ops.push(
          { op: "checkState", stack: job.stack, version: state?.version ?? 0 },
          {
            op: "checkPlan",
            planId: (plan as PlanRecord).id,
            version: (plan as PlanRecord).version,
          },
        );
      }
      // A plan that went past applies blocked by attention is valid only while that attention
      // stands: the transaction fails if the stack state changed since it was read.
      if (skipped > 0 && state)
        ops.push({
          op: "checkState",
          stack: job.stack,
          version: state.version,
        });
      if (expired && lease && job.phase === "plan" && !state?.attention)
        ops.push(
          this.attention(job.stack, state, {
            reason: "lease-expired",
            jobId: (holder as NonNullable<typeof holder>).jobId,
          }),
        );
      const fencingToken = (lease?.fencingToken ?? 0) + 1;
      // effectiveTimeout includes minOverSlots(credentialExpiry) - now - margin ("Timeouts").
      const deadline =
        now +
        (job.phase === "apply" && job.credentials?.expiresAt !== undefined
          ? Math.min(
              job.timeoutMs,
              credentialTimeoutMs(job.credentials.expiresAt, now),
            )
          : job.timeoutMs);
      const acquired = this.step(
        job,
        { type: "lease.acquired", fencingToken },
        {
          deadline,
          generation: state?.generation ?? 0,
          queueKey: undefined,
        },
      );
      if (!acquired.ok) return { outcome: "not-waiting", job };
      ops.unshift(
        {
          op: "takeLease",
          stack: job.stack,
          expectedToken: lease ? lease.fencingToken : null,
          now,
          jobId: job.id,
          fencingToken,
          acquiredAt: now,
          expiresAt: deadline + this.marginOf(job),
        },
        acquired.op,
        { op: "dequeue", stack: job.stack, key: job.queueKey as string },
      );
      ops.push(
        this.audit(job.stack, "lease.acquired", {
          jobId: job.id,
          data: {
            fencingToken,
            expiresAt: deadline + this.marginOf(job),
            ...(expired ? { tookOverFrom: holder?.jobId ?? null } : {}),
          },
        }),
      );
      if ((await this.store.transact(ops)).ok)
        return { outcome: "acquired", job: acquired.next };
    }
    return last
      ? { outcome: "waiting", reason: "contended", job: last }
      : { outcome: "missing" };
  }

  private marginOf(job: JobRecord): number {
    return job.backstopMarginMs ?? this.margin;
  }

  /**
   * How many queue entries a leased job may go past to take the lease, or undefined when it must
   * wait. Normally only the head may take it. While the stack needs attention, a plan-phase job
   * may go past the apply-phase jobs ahead of it, which cannot run until the stack is unlocked
   * (an `unlock` job is never gone past). Entries beyond the first {@link QUEUE_SCAN_LIMIT} are
   * not looked at, so a job further back waits.
   */
  private async skippedAhead(
    job: JobRecord,
    state: StackState | null,
  ): Promise<number | undefined> {
    if (!job.queueKey) return undefined;
    const mayGoPast = job.phase === "plan" && state?.attention !== undefined;
    const entries = await this.store.listQueue(
      job.stack,
      mayGoPast ? QUEUE_SCAN_LIMIT : 1,
    );
    let skipped = 0;
    for (const entry of entries) {
      if (entry.jobId === job.id) return skipped;
      if (!mayGoPast || entry.phase !== "apply" || entry.kind === "unlock")
        return undefined;
      skipped++;
    }
    return undefined;
  }

  private attention(
    stack: string,
    state: StackState | null,
    fields: Pick<Attention, "reason" | "jobId" | "lockId">,
  ): StoreOp {
    const version = state?.version ?? 0;
    return {
      op: "putState",
      expectedVersion: version,
      state: {
        stack,
        generation: 0,
        ...state,
        version: version + 1,
        attention: state?.attention ?? {
          id: this.ids.next(),
          since: this.clock.now(),
          ...fields,
        },
      },
    };
  }

  /** End a waiting job (timeout, staleness, cancellation) and drop its queue entry. */
  private async endWaiting(
    job: JobRecord,
    event: JobEvent,
    outcome: { reason: string; message: string },
  ): Promise<JobRecord | undefined> {
    const ended = this.step(job, event, { queueKey: undefined, outcome });
    if (!ended.ok) return undefined;
    const ops: StoreOp[] = [ended.op];
    if (job.queueKey)
      ops.push({ op: "dequeue", stack: job.stack, key: job.queueKey });
    if (job.phase === "apply" && job.kind !== "unlock")
      ops.push(...this.credentialDeletes(job.stack, job.planId));
    ops.push(
      this.audit(job.stack, `job.${ended.next.status.toLowerCase()}`, {
        jobId: job.id,
        data: { reason: outcome.reason },
      }),
    );
    return (await this.store.transact(ops)).ok ? ended.next : undefined;
  }

  /**
   * `executor.started`, accepted only while the job holds the lease it was given. `patch` is what
   * the workflow copies onto the job for the runner (`run`, an auto job's apply-phase `source`
   * with its plan's digest, an unlock job's source, the executor key).
   */
  async start(
    jobId: string,
    fencingToken: number,
    patch: Partial<Pick<JobRecord, "run" | "source" | "executor">> = {},
  ): Promise<StepOutcome> {
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const job = await this.store.getJob(jobId);
      if (!job) return { ok: false, reason: "missing", message: jobId };
      const started = this.step(
        job,
        {
          type: "executor.started",
          fencingToken,
        },
        patch,
      );
      if (!started.ok) return started;
      const ops: StoreOp[] = [started.op];
      if (takesLease(job))
        ops.push({
          op: "checkLease",
          stack: job.stack,
          jobId,
          fencingToken,
          unexpiredAt: this.clock.now(),
        });
      if ((await this.store.transact(ops)).ok)
        return { ok: true, job: started.next };
      const fenced = await this.leaseLost(job, fencingToken);
      if (fenced) return fenced;
    }
    return { ok: false, reason: "contended", message: jobId };
  }

  private async leaseLost(
    job: JobRecord,
    fencingToken: number,
  ): Promise<Refusal<"fenced"> | undefined> {
    if (!takesLease(job)) return undefined;
    const lease = await this.store.getLease(job.stack);
    if (
      lease?.holder?.jobId === job.id &&
      lease.fencingToken === fencingToken &&
      lease.holder.expiresAt > this.clock.now()
    )
      return undefined;
    return {
      ok: false,
      reason: "fenced",
      message: `job ${job.id} no longer holds the lease of stack ${job.stack} with token ${fencingToken}`,
    };
  }

  /**
   * Leave a leased status: the runner's outcome as the orchestrator records it, in one transaction
   * with the lease's release. Success events need the lease still held and unexpired; `failed`,
   * `timed.out` and `cancelled` land even after the lease was lost. The caller must know the
   * executor has stopped: releasing the lease while Terraform runs would let applies overlap.
   */
  async finish(
    jobId: string,
    fencingToken: number,
    event: FinishEvent,
    extras: FinishExtras = {},
  ): Promise<StepOutcome> {
    const fenced = FENCED_EVENTS.has(event.type);
    let release = true;
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const job = await this.store.getJob(jobId);
      if (!job) return { ok: false, reason: "missing", message: jobId };
      if (!LEASED_STATUSES.has(job.status))
        return {
          ok: false,
          reason: TERMINAL_STATUSES.has(job.status) ? "terminal" : "invalid",
          message: `job ${jobId} is ${job.status}, not running`,
        };
      const now = this.clock.now();
      const finished = this.step(
        job,
        event,
        extras.outcome ? { outcome: extras.outcome } : {},
      );
      if (!finished.ok) return finished;
      const ops: StoreOp[] = [finished.op];
      // An apply is done with the lent credentials however it ended: one apply per lending.
      if (job.phase === "apply" && job.kind !== "unlock")
        ops.push(...this.credentialDeletes(job.stack, job.planId));
      const leased = takesLease(job);
      if (leased && release)
        ops.push({
          op: "releaseLease",
          stack: job.stack,
          jobId,
          fencingToken,
          ...(fenced ? { unexpiredAt: now } : {}),
        });
      const state = await this.store.getStackState(job.stack);
      let next: StackState | null = state;
      if (event.type === "plan.completed") {
        if (!extras.plan)
          return {
            ok: false,
            reason: "invalid",
            message: "plan.completed records the plan",
          };
        const { sourceDigest, generator, ...result } = extras.plan;
        const recorded = recordedSource(job, sourceDigest, generator);
        if (!recorded.ok) return recorded;
        ops.push({
          op: "putPlan",
          plan: {
            ...result,
            ...recorded.fields,
            id: job.planId as string,
            stack: job.stack,
            jobId,
            version: 1,
            state: "valid",
            generation: job.generation ?? 0,
            createdAt: now,
            ...(job.sha === undefined ? {} : { sha: job.sha }),
          },
        });
      }
      let applied = false;
      if (event.type === "apply.completed") {
        const base: StackState = state ?? {
          stack: job.stack,
          version: 0,
          generation: 0,
        };
        if (job.kind === "unlock") {
          next = { ...base };
          if (next.attention?.id === job.unlock?.attentionId)
            delete next.attention;
        } else {
          const plan = job.planId ? await this.store.getPlan(job.planId) : null;
          if (!plan)
            return {
              ok: false,
              reason: "invalid",
              message: "the applied plan is missing",
            };
          applied = true;
          next = {
            ...base,
            generation: base.generation + 1,
            ...(plan.sha === undefined ? {} : { lastAppliedSha: plan.sha }),
          };
          ops.push({
            op: "updatePlan",
            expectedVersion: plan.version,
            plan: {
              ...plan,
              version: plan.version + 1,
              state: "applied",
              closedBy: jobId,
              closedAt: now,
            },
          });
          if (job.kind === "apply") {
            const planJob = await this.store.getJob(plan.jobId);
            if (planJob?.status === "ARMED") {
              const done = this.step(planJob, { type: "plan.applied" });
              if (done.ok) ops.push(done.op);
            }
          }
        }
      }
      if (extras.lock?.mayBeHeld) {
        const base: StackState = next ?? {
          stack: job.stack,
          version: 0,
          generation: 0,
        };
        if (!base.attention)
          next = {
            ...base,
            attention: {
              id: this.ids.next(),
              since: now,
              reason: "lock-may-be-held",
              jobId,
              ...(extras.lock.id ? { lockId: extras.lock.id } : {}),
            },
          };
        ops.push(
          this.audit(job.stack, "stack.needsAttention", {
            jobId,
            data: {
              reason: "lock-may-be-held",
              ...(extras.lock.id ? { lockId: extras.lock.id } : {}),
            },
          }),
        );
      }
      if (next && next !== state) {
        const version = state?.version ?? 0;
        ops.push({
          op: "putState",
          expectedVersion: version,
          state: { ...next, version: version + 1 },
        });
      }
      ops.push(
        this.audit(job.stack, `job.${finished.next.status.toLowerCase()}`, {
          jobId,
          ...(job.planId ? { planId: job.planId } : {}),
          data: { event: event.type, fencingToken },
        }),
      );
      if ((await this.store.transact(ops)).ok) {
        if (applied) await this.sweepStale(job.stack);
        return { ok: true, job: finished.next };
      }
      if (leased && release) {
        const lease = await this.store.getLease(job.stack);
        const ours =
          lease?.holder?.jobId === jobId && lease.fencingToken === fencingToken;
        if (
          fenced &&
          (!ours || (lease?.holder?.expiresAt ?? 0) <= this.clock.now())
        )
          return {
            ok: false,
            reason: "fenced",
            message: `job ${jobId} no longer holds the lease of stack ${job.stack} with token ${fencingToken}`,
          };
        // The lease is gone (reaped or taken over): record the outcome without it.
        if (!ours) release = false;
      }
    }
    return { ok: false, reason: "contended", message: jobId };
  }

  /**
   * Staleness (ARCHITECTURE.md): every plan of the stack computed at an older apply generation
   * becomes `stale`, and its plan job `STALE`. The generation bump in the apply's own transaction
   * already makes them unusable; this sweep records it and is safe to repeat.
   */
  async sweepStale(stack: string): Promise<string[]> {
    const state = await this.store.getStackState(stack);
    const marked: string[] = [];
    for (const planId of await this.store.listValidPlans(stack))
      for (let attempt = 0; attempt < this.attempts; attempt++) {
        const plan = await this.store.getPlan(planId);
        if (plan?.state !== "valid" || planIsCurrent(plan, state)) break;
        const now = this.clock.now();
        const ops: StoreOp[] = [
          {
            op: "updatePlan",
            expectedVersion: plan.version,
            plan: {
              ...plan,
              version: plan.version + 1,
              state: "stale",
              closedAt: now,
            },
          },
        ];
        const planJob = await this.store.getJob(plan.jobId);
        if (planJob && planJob.phase === "plan" && GATED.has(planJob.status)) {
          const stale = this.step(
            planJob,
            { type: "stale" },
            {
              outcome: {
                reason: "plan-stale",
                message: "another apply changed the stack",
              },
            },
          );
          if (stale.ok) ops.push(stale.op);
        }
        ops.push(
          this.audit(stack, "plan.stale", { planId, jobId: plan.jobId }),
        );
        ops.push(...this.credentialDeletes(stack, planId));
        if ((await this.store.transact(ops)).ok) {
          marked.push(planId);
          break;
        }
      }
    return marked;
  }

  /**
   * Events outside the lease: the approval gate (`gate.opened`, `approval.*`, `credentials.*`),
   * an auto job's `apply.queued` (which enqueues its apply phase), and `stale` or `cancelled` for
   * a job that is waiting or gated. Leased jobs leave their status through `finish`.
   */
  async advance(
    jobId: string,
    event: AdvanceEvent,
    principal: PrincipalSnapshot = SYSTEM_PRINCIPAL,
    extras: {
      outcome?: { reason: string; message?: string };
      /** Only from this status (the gate's compare-and-set). */
      from?: JobStatus;
      /** For `credentials.met`: the slots' deadline and earliest expiry. */
      credentials?: { deadline: number; expiresAt: number };
    } = {},
  ): Promise<StepOutcome> {
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const job = await this.store.getJob(jobId);
      if (!job) return { ok: false, reason: "missing", message: jobId };
      if (LEASED_STATUSES.has(job.status))
        return {
          ok: false,
          reason: "leased",
          message: `job ${jobId} holds the lease; stop its executor and finish it`,
        };
      if (extras.from !== undefined && job.status !== extras.from)
        return {
          ok: false,
          reason: "conflict",
          message: `job ${jobId} is ${job.status}, not ${extras.from}`,
        };
      const now = this.clock.now();
      const patch: Partial<JobRecord> = extras.outcome
        ? { outcome: extras.outcome }
        : {};
      if (event.type === "gate.opened")
        patch.gate = { openedAt: now, stages: {} };
      if (
        event.type === "approval.rejected" ||
        event.type === "approval.expired" ||
        event.type === "approval.met" ||
        event.type === "credentials.met" ||
        event.type === "credentials.expired"
      )
        if (job.gate?.token) {
          const { token: _token, ...gate } = job.gate;
          patch.gate = gate;
        }
      // The approved plan waits for its slots from now (`credentials.timeout`).
      if (event.type === "approval.met") patch.credentials = { since: now };
      if (event.type === "credentials.met" && extras.credentials)
        patch.credentials = { ...job.credentials, ...extras.credentials };
      if (WAITING.has(job.status)) patch.queueKey = undefined;
      if (event.type === "apply.queued") {
        patch.queuedAt = now;
        patch.queueKey = queueKey(now, job.id);
      }
      const stepped = this.step(job, event, patch);
      if (!stepped.ok) return stepped;
      const ops: StoreOp[] = [stepped.op];
      if (WAITING.has(job.status) && job.queueKey)
        ops.push({ op: "dequeue", stack: job.stack, key: job.queueKey });
      if (TERMINAL_STATUSES.has(stepped.next.status) && job.kind !== "unlock")
        ops.push(...this.credentialDeletes(job.stack, job.planId));
      if (event.type === "apply.queued")
        ops.push({
          op: "enqueue",
          entry: {
            stack: job.stack,
            key: stepped.next.queueKey as string,
            jobId,
            kind: job.kind,
            phase: "apply",
            ...(job.sha === undefined ? {} : { sha: job.sha }),
            enqueuedAt: now,
          },
        });
      ops.push(
        this.audit(job.stack, `job.${event.type}`, { jobId, principal }),
      );
      if ((await this.store.transact(ops)).ok)
        return { ok: true, job: stepped.next };
    }
    return { ok: false, reason: "contended", message: jobId };
  }

  /**
   * Record a cancellation of a job that holds the lease (`job:cancel`, checked by the caller).
   * Its status does not change: the workflow sees the request, stops the executor through the
   * runner's graceful stop, and records the runner's outcome with `finish`. Idempotent.
   */
  async requestCancel(
    jobId: string,
    principal: PrincipalSnapshot,
    reason?: string,
  ): Promise<StepOutcome> {
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const job = await this.store.getJob(jobId);
      if (!job) return { ok: false, reason: "missing", message: jobId };
      if (TERMINAL_STATUSES.has(job.status))
        return {
          ok: false,
          reason: "terminal",
          message: `job ${jobId} is already ${job.status}`,
        };
      if (job.cancelRequested) return { ok: true, job };
      const next: JobRecord = {
        ...job,
        version: job.version + 1,
        updatedAt: this.clock.now(),
        cancelRequested: {
          at: this.clock.now(),
          by: principal.canonicalId,
          ...(reason ? { reason } : {}),
        },
      };
      const result = await this.store.transact([
        {
          op: "updateJob",
          job: next,
          expected: { status: job.status, version: job.version },
        },
        this.audit(job.stack, "job.cancelRequested", { jobId, principal }),
      ]);
      if (result.ok) return { ok: true, job: next };
    }
    return { ok: false, reason: "contended", message: jobId };
  }

  /**
   * Mark a stack `NEEDS_ATTENTION` for a job that ended outside `finish` (an executor that died
   * without a report). New applies are blocked until a force-unlock job clears it.
   */
  async markNeedsAttention(
    stack: string,
    fields: Pick<Attention, "jobId" | "lockId"> & {
      reason?: Attention["reason"];
    },
  ): Promise<StackState | undefined> {
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const state = await this.store.getStackState(stack);
      if (state?.attention) return state;
      const op = this.attention(stack, state, {
        reason: fields.reason ?? "lock-may-be-held",
        jobId: fields.jobId,
        ...(fields.lockId ? { lockId: fields.lockId } : {}),
      });
      if (
        (
          await this.store.transact([
            op,
            this.audit(stack, "stack.needsAttention", {
              jobId: fields.jobId,
              data: { reason: fields.reason ?? "lock-may-be-held" },
            }),
          ])
        ).ok
      )
        return (op as Extract<StoreOp, { op: "putState" }>).state;
    }
    return undefined;
  }

  /**
   * Clearing `NEEDS_ATTENTION` (`stack:unlock`, checked by the caller) runs a force-unlock job with
   * the lock ID the runner recorded. The job goes to the front of the queue and is the only
   * apply-phase job that may take the lease while the stack needs attention; its success clears it.
   * The runner's `runUnlockJob` force-unlocks it, reading the ID from an `s3` backend when none
   * was recorded.
   */
  async requestUnlock(
    stack: Pick<
      SchedulerStack,
      "name" | "plans" | "queueTimeoutMs" | "backstopMarginMs"
    >,
    requester: PrincipalSnapshot,
    timeoutMs: number,
  ): Promise<UnlockOutcome> {
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const state = await this.store.getStackState(stack.name);
      const attention = state?.attention;
      if (!state || !attention)
        return {
          ok: false,
          reason: "not-needed",
          message: `stack ${stack.name} does not need attention`,
        };
      if (attention.unlockJobId) {
        const pending = await this.store.getJob(attention.unlockJobId);
        if (pending && !TERMINAL_STATUSES.has(pending.status))
          return {
            ok: false,
            reason: "unlock-pending",
            message: `force-unlock job ${pending.id} is already ${pending.status}`,
          };
      }
      const now = this.clock.now();
      const id = this.ids.next();
      const job: JobRecord = {
        ...newJob(id, "unlock"),
        stack: stack.name,
        submittedAt: now,
        updatedAt: now,
        queuedAt: now,
        requester,
        plans: stack.plans,
        timeoutMs,
        queueTimeoutMs: stack.queueTimeoutMs,
        ...backstopMargin(stack),
        queueKey: queueKey(0, id),
        unlock: {
          attentionId: attention.id,
          ...(attention.lockId ? { lockId: attention.lockId } : {}),
        },
      };
      const result = await this.store.transact([
        { op: "putJob", job },
        {
          op: "enqueue",
          entry: {
            stack: stack.name,
            key: job.queueKey as string,
            jobId: id,
            kind: "unlock",
            phase: "apply",
            enqueuedAt: now,
          },
        },
        {
          op: "putState",
          expectedVersion: state.version,
          state: {
            ...state,
            version: state.version + 1,
            attention: { ...attention, unlockJobId: id },
          },
        },
        this.audit(stack.name, "stack.unlockRequested", {
          jobId: id,
          principal: requester,
          data: { attentionId: attention.id },
        }),
      ]);
      if (result.ok) return { ok: true, job };
    }
    return { ok: false, reason: "contended", message: stack.name };
  }

  /**
   * Change a gated job's gate record (stage openings, the waiting task token, carry-over links
   * done) without changing its status. `update` sees the current record and returns the new one,
   * or `null` when nothing is to change. The job must be in `status`.
   */
  async updateGate(
    jobId: string,
    status: JobStatus | readonly JobStatus[],
    update: (gate: GateRecord) => GateRecord | null,
    /** Audit events written in the same transaction (S11a: `review.requested`). */
    events: (
      job: JobRecord,
      gate: GateRecord,
    ) => {
      type: string;
      data?: JsonValue;
    }[] = () => [],
  ): Promise<StepOutcome> {
    const statuses: readonly JobStatus[] =
      typeof status === "string" ? [status] : status;
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const job = await this.store.getJob(jobId);
      if (!job) return { ok: false, reason: "missing", message: jobId };
      // A stack with `approval: none` has no gate record until it waits for credential slots.
      const current =
        job.gate ??
        (job.status === "AWAITING_APPROVAL"
          ? undefined
          : { openedAt: job.updatedAt, stages: {} });
      if (!statuses.includes(job.status) || !current)
        return {
          ok: false,
          reason: "conflict",
          message: `job ${jobId} is ${job.status}, not ${statuses.join(" or ")} with a gate`,
        };
      const gate = update(structuredClone(current));
      if (gate === null) return { ok: true, job };
      if (gate.token === undefined) delete gate.token;
      const next: JobRecord = {
        ...job,
        gate,
        version: job.version + 1,
        updatedAt: this.clock.now(),
      };
      const result = await this.store.transact([
        {
          op: "updateJob",
          job: next,
          expected: { status: job.status, version: job.version },
        },
        ...events(job, gate).map((event) =>
          this.audit(job.stack, event.type, {
            jobId: job.id,
            ...(job.planId ? { planId: job.planId } : {}),
            ...(event.data === undefined ? {} : { data: event.data }),
          }),
        ),
      ]);
      if (result.ok) return { ok: true, job: next };
    }
    return { ok: false, reason: "contended", message: jobId };
  }

  /**
   * Record a decision on a plan (append-only), conditioned on the plan record being unchanged
   * since the caller evaluated it. A decision of that ID that exists already is returned as
   * `exists` (an idempotent retry, or a carry-over link recorded before).
   */
  async recordDecision(
    decision: DecisionRecord,
    planVersion: number,
  ): Promise<
    | { ok: true; decision: DecisionRecord }
    | { ok: false; reason: "exists"; message: string; decision: DecisionRecord }
    | Refusal<"conflict" | "invalid">
  > {
    const existing = await this.store.getDecision(decision.id);
    if (existing)
      return {
        ok: false,
        reason: "exists",
        message: `decision ${decision.id} exists`,
        decision: existing,
      };
    // A withdrawal also takes back the credentials the principal lent the plan.
    const lent = new Set<string>();
    if (decision.decision === "withdraw")
      for (const slot of this.credentialSlots(decision.stack)) {
        const record = await this.store.getCredential(decision.planId, slot, 0);
        if (record?.principal.canonicalId === decision.principal.canonicalId)
          lent.add(slot);
      }
    const result = await this.store.transact([
      ...(lent.size
        ? this.credentialDeletes(decision.stack, decision.planId, lent)
        : []),
      { op: "putDecision", decision },
      { op: "checkPlan", planId: decision.planId, version: planVersion },
      this.audit(decision.stack, `decision.${decision.decision}`, {
        planId: decision.planId,
        principal: decision.principal,
        data: {
          decisionId: decision.id,
          obligations: decision.obligationIds,
          ...(decision.carriedFrom
            ? {
                carriedFrom: {
                  planId: decision.carriedFrom.planId,
                  decisionId: decision.carriedFrom.decisionId,
                },
              }
            : {}),
          // A managed reviewer's verdict (S11a): who, the risk, and why it abstained.
          ...(decision.review
            ? {
                review: {
                  reviewer: decision.review.reviewer,
                  risk: decision.review.risk,
                  findings: decision.review.findings.length,
                  ...(decision.review.abstain
                    ? { abstain: { ...decision.review.abstain } }
                    : {}),
                },
              }
            : {}),
        },
      }),
    ]);
    if (result.ok) return { ok: true, decision };
    const raced = await this.store.getDecision(decision.id);
    if (raced)
      return {
        ok: false,
        reason: "exists",
        message: `decision ${decision.id} exists`,
        decision: raced,
      };
    return {
      ok: false,
      reason: "conflict",
      message: `plan ${decision.planId} changed; evaluate it again`,
    };
  }

  /** Whether a plan can still be applied. */
  /**
   * Store a slot's validated credentials (the API validated, bound and encrypted them). Accepted
   * while the plan job waits for approval or credentials and the plan is current, in one
   * transaction that also moves the plan job's version, so a concurrent rejection, staleness or
   * cancellation (which deletes the records) cannot leave this one behind. A new supply replaces
   * the slot's record.
   */
  async supplyCredentials(
    credential: CredentialRecord,
    options: { dropCodeId?: string } = {},
  ): Promise<
    | { ok: true; job: JobRecord }
    | Refusal<
        | "missing"
        | "not-accepting"
        | "plan-not-current"
        | "contended"
        | "drop-code-used"
      >
  > {
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const plan = await this.store.getPlan(credential.planId);
      const job = plan ? await this.store.getJob(plan.jobId) : null;
      if (!plan || !job || job.id !== credential.planJobId)
        return {
          ok: false,
          reason: "missing",
          message: `plan ${credential.planId} has no plan job ${credential.planJobId}`,
        };
      if (
        job.status !== "AWAITING_APPROVAL" &&
        job.status !== "AWAITING_CREDENTIALS"
      )
        return {
          ok: false,
          reason: "not-accepting",
          message: `plan ${plan.id}'s job is ${job.status}; credentials are accepted while it awaits approval or credentials`,
        };
      const state = await this.store.getStackState(plan.stack);
      if (!planIsCurrent(plan, state))
        return {
          ok: false,
          reason: "plan-not-current",
          message: `plan ${plan.id} is not a current plan of stack ${plan.stack}`,
        };
      const now = this.clock.now();
      const touched: JobRecord = {
        ...job,
        version: job.version + 1,
        updatedAt: now,
      };
      const result = await this.store.transact([
        {
          op: "updateJob",
          job: touched,
          expected: { status: job.status, version: job.version },
        },
        { op: "checkPlan", planId: plan.id, version: plan.version },
        { op: "putCredential", credential },
        this.audit(plan.stack, "credentials.supplied", {
          jobId: job.id,
          planId: plan.id,
          principal: credential.principal,
          data: {
            slot: credential.slot,
            callerArn: credential.callerArn,
            mode: credential.mode,
            expiresAt: credential.expiresAt,
            ...(options.dropCodeId ? { dropCode: true } : {}),
          },
        }),
        // A drop code is used up by the supply it carries, in the same transaction (S10).
        ...(options.dropCodeId
          ? [{ op: "takeDropCode" as const, id: options.dropCodeId, now }]
          : []),
      ]);
      if (result.ok) return { ok: true, job: touched };
      if (options.dropCodeId && result.failed === 4)
        return {
          ok: false,
          reason: "drop-code-used",
          message: "the drop code was used already or has expired",
        };
    }
    return {
      ok: false,
      reason: "contended",
      message: `plan ${credential.planId} is contended; retry`,
    };
  }

  /**
   * Issue a drop code (S10): the record (the code's SHA-256, never the code) and an audit event,
   * while the plan job takes credentials.
   */
  async issueDropCode(
    code: DropCodeRecord,
  ): Promise<{ ok: true } | Refusal<"not-accepting" | "contended">> {
    const job = await this.store.getJob(code.planJobId);
    if (
      !job ||
      (job.status !== "AWAITING_APPROVAL" &&
        job.status !== "AWAITING_CREDENTIALS")
    )
      return {
        ok: false,
        reason: "not-accepting",
        message: `plan ${code.planId} takes no credentials now`,
      };
    const result = await this.store.transact([
      { op: "putDropCode", code },
      this.audit(code.stack, "credentials.dropCodeIssued", {
        jobId: job.id,
        planId: code.planId,
        principal: code.principal,
        data: { slot: code.slot, expiresAt: code.expiresAt },
      }),
    ]);
    return result.ok
      ? { ok: true }
      : { ok: false, reason: "contended", message: "retry" };
  }

  async planCurrent(planId: string): Promise<boolean> {
    const plan = await this.store.getPlan(planId);
    return plan
      ? planIsCurrent(plan, await this.store.getStackState(plan.stack))
      : false;
  }
}

/** For tests and the orchestrator: whether a lease record is held at `now`. */
export function leaseHeld(lease: LeaseRecord | null, now: number): boolean {
  return lease?.holder !== undefined && lease.holder.expiresAt >= now;
}
