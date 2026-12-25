/**
 * The `Store` port (ARCHITECTURE.md, "Ports" and "Jobs, queueing and concurrency"): jobs, queue
 * entries, the stack lease, stack state, plans, approval decisions, credential records, audit
 * events and the runner's own records.
 *
 * Writes go through `transact`, a list of typed operations applied atomically, each with its own
 * condition. The domain logic (which operations make up a submission, an acquisition or an apply's
 * completion) lives once, in the scheduler (`scheduler.ts`); adapters only map operations onto
 * conditional writes, and the contract suite in `packages/testing` checks every condition.
 */
import type { Job, JobPhase, JobStatus } from "./job-state.js";
import type { Actor, PrincipalKind } from "./principal.js";
import type { ReviewRecord } from "./reviewer.js";
import type { GeneratorRecord, PinnedSource } from "./sources.js";
import {
  type PlansMode,
  SLOT_ID,
  STACK_NAME_RULE,
  type StackEntryView,
} from "./stack-registry.js";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Job, plan, decision and audit event IDs: safe in store keys, IAM tag values and S3 prefixes. */
export const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Who asked, decided or acted; the audit keeps the canonical ID and, later, the raw claims. */
export interface PrincipalSnapshot {
  kind: PrincipalKind | "system";
  issuer: string;
  subject: string;
  canonicalId: string;
  actor: Actor | "system";
  /** The verified claims, for the audit trail and obligation eligibility. */
  claims?: Record<string, JsonValue>;
  /** The source asserts only verified email addresses (proxies with `assumeEmailVerified`). */
  emailTrusted?: boolean;
  /** Claims a directory resolver added to rather than the source asserting them (S10). */
  resolvedClaims?: string[];
}

/** The scheduler's own identity, for events no principal caused (staleness, lease expiry). */
export const SYSTEM_PRINCIPAL: PrincipalSnapshot = {
  kind: "system",
  issuer: "seifert",
  subject: "scheduler",
  canonicalId: "system:scheduler",
  actor: "system",
};

export interface JobRecord extends Job {
  stack: string;
  submittedAt: number;
  updatedAt: number;
  requester: PrincipalSnapshot;
  /** The stack's `plans` mode when the job was submitted. */
  plans: PlansMode;
  /** The pinned version (commit SHA or S3 `versionId`; `pinnedVersion(source)` when pinned). */
  sha?: string;
  /**
   * The pinned source, resolved at submission (`Source.resolve`). An apply carries its plan's,
   * with the tree digest the plan job recorded, which the runner checks.
   */
  source?: PinnedSource;
  /** For a plan or auto job, the plan it produced; for an apply job, the plan it applies. */
  planId?: string;
  /** `effectiveTimeout` in milliseconds, computed at submission (ARCHITECTURE.md, "Timeouts"). */
  timeoutMs: number;
  /** The stack's `queueTimeout` in milliseconds. */
  queueTimeoutMs: number;
  /** The stack's `backstopMargin` in milliseconds, when it sets one; else the scheduler's default. */
  backstopMarginMs?: number;
  /** The queue entry's key while the job waits for the lease. */
  queueKey?: string;
  /** When the current phase was queued; `queueTimeoutMs` runs from here. */
  queuedAt: number;
  /** The hard deadline (epoch ms) of the current phase, fixed when it started. */
  deadline?: number;
  /** The stack's apply generation when the current phase started. */
  generation?: number;
  /** Values for the stack's declared variables, validated at submission. */
  variables?: Record<string, JsonValue>;
  /** For an `unlock` job: the attention it clears and the lock ID to force-unlock. */
  unlock?: { attentionId: string; lockId?: string };
  /** For a `coalesce` plan replaced by a newer one. */
  replacedBy?: string;
  /** Why the job ended, for terminal statuses. */
  outcome?: { reason: string; message?: string };
  /**
   * What the runner needs beyond the job itself, copied by the orchestrator when the phase starts
   * (`Scheduler.start`): the runner's job session reads only `JOB#<jobId>` and `RUN#<jobId>`.
   */
  run?: JobRunInputs;
  /**
   * A cancellation asked for while the job held the lease: the workflow stops the executor
   * (the runner's graceful stop) and records the runner's outcome. A job that does not hold the
   * lease is cancelled at once instead.
   */
  cancelRequested?: { at: number; by: string; reason?: string };
  /** The client's idempotency key (its digest, with the requester's ID) and the request's digest. */
  idempotency?: { key: string; request: string };
  /** The executor run of the current phase, once the workflow knows it. */
  executor?: { key: string; handle?: ExecutorHandleRecord };
  /**
   * The approval gate (S7): when it and each stage opened, and the task token of the wait the
   * gate is in (the API resumes it when a decision is recorded).
   */
  gate?: GateRecord;
  /** A plan job's plan whose approvals may carry over to this one (`carryOverFrom`). */
  carryOverFrom?: string;
  /** The request's job tags (`preconditions.requiredJobTags` names the ones a stack requires). */
  tags?: Record<string, string>;
  /**
   * Credential slots (S8). On a plan or auto job: when it started waiting for them (`since`,
   * at `approval.met`) and, once armed, the slots' deadline (the first `expiresAt -
   * minRemaining`) and earliest expiry. An apply job copies the latter two at submission. Armed
   * applies wait for the lease until `deadline`; the hard deadline stays before `expiresAt`.
   */
  credentials?: { since?: number; deadline?: number; expiresAt?: number };
}

export interface GateRecord {
  openedAt: number;
  stages: Record<string, number>;
  token?: string;
  /** Carry-over links were recorded (once, when the gate opened). */
  linked?: boolean;
  /** Managed reviews requested (S11a), by reviewer. */
  reviews?: Record<string, ReviewAttempt>;
}

/**
 * One managed review's attempt (S11a). `attempt` is the secret that identifies it (never shown in
 * views); `bundleDigest` is set before the request is sent, so a verdict can be checked against it.
 */
export interface ReviewAttempt {
  /** When the gate asked (epoch ms). */
  at: number;
  attempt: string;
  /** The verdict is due by then (epoch ms). */
  expiresAt: number;
  bundleDigest?: string;
  /** When the reviewer accepted the request. */
  sentAt?: number;
}

/** `ExecutorHandle` (`executor.ts`) as the store keeps it. */
export interface ExecutorHandleRecord {
  executor: string;
  id: string;
  jobId: string;
  startedAt: number;
  details?: Readonly<Record<string, string>>;
}

/** The stack's registry entry as the runner reads it (approval policy aside, TODO(S7)). */
export type StackSnapshot = Omit<StackEntryView, "approval">;

export interface JobRunInputs {
  /** The stack's registry entry when the phase started. */
  stack: StackSnapshot;
  /**
   * The source access token the workflow minted (`Source.mint`), encrypted by the vault under
   * `sourceTokenContext(jobId)`; absent when the source needs none (S3).
   */
  sourceToken?: { ciphertext: string; expiresAt: number };
  /** For an apply phase: the plan record's hashes and fingerprints, checked again by the runner. */
  plan?: {
    sha256: string;
    jsonSha256: string;
    fingerprint: string;
    obligationFingerprints: Record<string, string>;
    /** The scopes the plan was fingerprinted with, so the apply checks the same ones. */
    obligations?: ObligationScope[];
    generator?: GeneratorRecord;
  };
  /** For a plan phase: the obligations of the stack's policy, for the runner to fingerprint. */
  obligations?: ObligationScope[];
  /**
   * For an apply phase of a stack with credential slots (S8): each slot's record as BeforeRun
   * read it. The runner decrypts the ciphertext under `credentialsContext` (the plan job's ID,
   * the plan, the slot, the supplier) and refuses a slot without one.
   */
  credentials?: RunCredential[];
}

export interface RunCredential {
  slot: string;
  planJobId: string;
  /** The supplier's canonical ID: part of the vault context and the slot session's `SourceIdentity`. */
  principal: string;
  ciphertext: string;
  mode: "assume" | "direct";
  accountId: string;
  expiresAt: number;
}

/** An obligation's id and change scope (`ChangeScope`), as the runner fingerprints it. */
export interface ObligationScope {
  id: string;
  scope: JsonValue;
}

export interface QueueEntry {
  stack: string;
  /** Sorts in FIFO order: `<position, 15 digits>#<jobId>`. */
  key: string;
  jobId: string;
  kind: Job["kind"];
  phase: Job["phase"];
  sha?: string;
  enqueuedAt: number;
}

export interface LeaseRecord {
  stack: string;
  /** Monotonic per stack; kept when the lease is released so the next one is larger. */
  fencingToken: number;
  /** The holder, absent once released or reaped. */
  holder?: { jobId: string; acquiredAt: number; expiresAt: number };
}

export type AttentionReason = "lock-may-be-held" | "lease-expired";
export interface Attention {
  id: string;
  since: number;
  reason: AttentionReason;
  /** The job whose runner may have left the Terraform state lock held. */
  jobId: string;
  /** The lock ID the runner recorded, when it could parse one. */
  lockId?: string;
  /** The force-unlock job clearing it, once requested. */
  unlockJobId?: string;
}

export interface StackState {
  stack: string;
  /** Compare-and-set version; a stack without a state record is version 0. */
  version: number;
  /** Bumped by every successful apply; a plan is current only at the generation it was made at. */
  generation: number;
  lastAppliedSha?: string;
  /** Set while the stack is `NEEDS_ATTENTION`. */
  attention?: Attention;
  /** TODO(S6): the standing "N excluded changes pending" count. */
  excludedChanges?: number;
  /** The audit export's position: the last exported audit key (`<ts>#<id>`). */
  auditCursor?: string;
}

export type PlanState = "valid" | "stale" | "applied";
export interface PlanRecord {
  id: string;
  stack: string;
  /** The plan (or auto) job that produced it. */
  jobId: string;
  version: number;
  state: PlanState;
  /** The stack's apply generation the plan was computed against. */
  generation: number;
  createdAt: number;
  sha?: string;
  /** The plan job's pinned source with the tree digest its runner recorded (`digest`). */
  source?: PinnedSource;
  /** The generator step that produced the planned root, when the stack has one. */
  generator?: GeneratorRecord;
  /** SHA-256 of `plan.bin`, hex. */
  sha256: string;
  /** SHA-256 of the plan JSON, hex. */
  jsonSha256: string;
  /** Change-set fingerprint (`hmac-sha256:<hex>`). */
  fingerprint: string;
  obligationFingerprints: Record<string, string>;
  /** The job that made it stale or applied it. */
  closedBy?: string;
  closedAt?: number;
  /** The runner's change summary (`ChangeSummary`); the evaluator derives the tier from it. */
  summary?: JsonValue;
  /** The changing instance addresses each obligation's scope matched. */
  obligationChanges?: Record<string, string[]>;
  /** Obligations the plan requires by id (allowed providers, provisioner exceptions). */
  requiredObligations?: string[];
  /** The scopes the runner fingerprinted, for the apply's check. */
  obligationScopes?: ObligationScope[];
}

/**
 * Append-only (ARCHITECTURE.md, "Approvals"). A carried-over approval is a new record on the new
 * plan (`carriedFrom`), bound to the new plan's hash and fingerprints, keeping the original time.
 */
export interface DecisionRecord {
  id: string;
  planId: string;
  stack: string;
  at: number;
  /** `abstain` is a managed reviewer's only (S11a): recorded, never counted. */
  decision: "approve" | "reject" | "withdraw" | "abstain";
  obligationIds: string[];
  principal: PrincipalSnapshot;
  /** What the approver saw: the plan hash and the obligation fingerprints. */
  planSha256: string;
  fingerprints: Record<string, string>;
  comment?: string;
  carriedFrom?: { planId: string; decisionId: string; givenAt: number };
  /** The client's idempotency key digest, when the decision was recorded with one. */
  idempotency?: { request: string };
  /** A managed reviewer's verdict (S11a): its risk, rationale, findings and any abstention reason. */
  review?: ReviewRecord;
}

/**
 * A slot's lent credentials (ARCHITECTURE.md, "Approver-supplied credentials"), written by the
 * API after validation and deleted when the plan is done with them. The ciphertext opens under
 * `credentialsContext({ planJobId, planId, slot, principal: principal.canonicalId })`.
 */
export interface CredentialRecord {
  planId: string;
  slot: string;
  /** The plan (or auto) job: the vault context's `jobId`. */
  planJobId: string;
  /** Vault ciphertext of the `LentCredentials` JSON. */
  ciphertext: string;
  principal: PrincipalSnapshot;
  /** `GetCallerIdentity` of the lent credentials, bound to `principal` by the slot's binding. */
  callerArn: string;
  /** The slot's mode and account when validated (an `assume` trial succeeded). */
  mode: "assume" | "direct";
  accountId: string;
  suppliedAt: number;
  /** Epoch ms; the record is absent for reads after it, and the backend's TTL deletes it. */
  expiresAt: number;
}

/**
 * A dashboard drop code (S10, ARCHITECTURE.md "Approver-supplied credentials"): a short-lived,
 * single-use code the dashboard issues to a signed-in supplier for one slot of one plan, which
 * the CLI redeems with that supplier's credentials, so secrets never pass through the browser.
 * The store keeps only the code's SHA-256 (`id`); redeeming deletes the record in the same
 * transaction that stores the credentials.
 */
export interface DropCodeRecord {
  /** SHA-256 of the code, hex. */
  id: string;
  planId: string;
  slot: string;
  planJobId: string;
  stack: string;
  /** The signed-in supplier the code was issued to; the credentials must bind to them. */
  principal: PrincipalSnapshot;
  issuedAt: number;
  expiresAt: number;
}

export interface AuditEvent {
  stack: string;
  at: number;
  id: string;
  type: string;
  principal: PrincipalSnapshot;
  jobId?: string;
  planId?: string;
  data?: JsonValue;
}

export interface RunnerProgressRecord {
  at: number;
  step: string;
  message: string;
}
export interface ArtifactPointerRecord {
  name: string;
  sha256: string;
  size: number;
  location: string;
}
export interface RunnerReportRecord {
  at: number;
  /** The phase the run was for: an `auto` job runs the runner once per phase. */
  phase: JobPhase;
  status: string;
  /** Whether Terraform may still hold the state lock, and its ID when known. */
  lock?: { mayBeHeld: boolean; id?: string };
  report: JsonValue;
}
/**
 * A runner's claim of a phase (S9): written once, when the runner starts working on the phase, by
 * the invocation that does the work. An executor without a backend view of its runs (Lambda: no
 * API lists or describes an invocation) reads it for `find` and `status`, and a second invocation
 * for the same phase (an at-least-once delivery) finds the claim taken and does nothing.
 */
export interface RunnerStartRecord {
  phase: JobPhase;
  at: number;
  /** The backend's identifier of the run (the Lambda request ID). */
  invocation: string;
  /** When the backend stops the run at the latest (Lambda's `Lambda-Runtime-Deadline-Ms`). */
  deadlineAt?: number;
}
/**
 * A request that the runner stop a phase gracefully (S9), for executors that cannot signal the
 * runner (Lambda has no stop API): `Executor.cancel` writes it, the runner polls for it and takes
 * the same path as SIGTERM. The first request is kept.
 */
export interface RunnerStopRequest {
  phase: JobPhase;
  at: number;
  reason: string;
}
export interface RunnerRecords {
  progress: RunnerProgressRecord[];
  warnings: JsonValue[];
  artifacts: ArtifactPointerRecord[];
  /** One report per phase. */
  reports: Partial<Record<JobPhase, RunnerReportRecord>>;
  /** The runner's claims of phases (absent when there is none). */
  starts?: Partial<Record<JobPhase, RunnerStartRecord>>;
  /** Stop requests by phase (absent when there is none). */
  stops?: Partial<Record<JobPhase, RunnerStopRequest>>;
}

/**
 * The runner's writes, for its own job only (ARCHITECTURE.md, "Runner writes"). They live apart
 * from the job record (`RUN#<jobId>` in DynamoDB), so the runner's session, confined to its job's
 * keys, cannot touch the status, version or fencing token.
 */
export interface RunnerJournal {
  readonly jobId: string;
  progress(event: { step: string; message: string }): Promise<void>;
  warning(warning: JsonValue): Promise<void>;
  /** Idempotent per name; a different pointer under a name already written is refused. */
  artifact(pointer: ArtifactPointerRecord): Promise<void>;
  /** Written once per phase; a second, different report for a phase is refused. */
  report(report: RunnerReportRecord): Promise<void>;
  /**
   * Claim a phase (written once per phase). A claim by another invocation is refused with
   * `RunnerJournalConflictError`; the same claim again is accepted.
   */
  started(start: RunnerStartRecord): Promise<void>;
}

export type StoreOp =
  /** Condition: the job does not exist. */
  | { op: "putJob"; job: JobRecord }
  /** Condition: the stored job has the expected status and version. */
  | {
      op: "updateJob";
      job: JobRecord;
      expected: { status: JobStatus; version: number };
    }
  /** Condition: the entry does not exist. */
  | { op: "enqueue"; entry: QueueEntry }
  /** Condition: the entry exists. */
  | { op: "dequeue"; stack: string; key: string }
  /**
   * The single conditional write of lease acquisition. Condition: with `expectedToken: null`, no
   * lease record exists; otherwise the record's token is `expectedToken` and it has no holder or
   * its holder expired (`expiresAt < now`). The new token must be `expectedToken + 1` (1 first).
   */
  | {
      op: "takeLease";
      stack: string;
      expectedToken: number | null;
      now: number;
      jobId: string;
      fencingToken: number;
      acquiredAt: number;
      expiresAt: number;
    }
  /**
   * Condition: held by `jobId` with `fencingToken` (and, with `unexpiredAt`, `expiresAt` after
   * it). Removes the holder and keeps the token.
   */
  | {
      op: "releaseLease";
      stack: string;
      jobId: string;
      fencingToken: number;
      unexpiredAt?: number;
    }
  /** Condition: the holder with `fencingToken` expired (`expiresAt < now`). Removes the holder. */
  | { op: "reapLease"; stack: string; fencingToken: number; now: number }
  /** Condition: held by `jobId` with `fencingToken` and `expiresAt > unexpiredAt`. */
  | {
      op: "checkLease";
      stack: string;
      jobId: string;
      fencingToken: number;
      unexpiredAt: number;
    }
  /** Condition: the stored version is `expectedVersion` (0: no state record). */
  | { op: "putState"; state: StackState; expectedVersion: number }
  /** Condition: the stored version is `version` (0: no state record). */
  | { op: "checkState"; stack: string; version: number }
  /** Condition: the plan does not exist. */
  | { op: "putPlan"; plan: PlanRecord }
  /** Condition: the stored version is `expectedVersion`. */
  | { op: "updatePlan"; plan: PlanRecord; expectedVersion: number }
  /** Condition: the stored version is `version`. */
  | { op: "checkPlan"; planId: string; version: number }
  /** Condition: the decision does not exist (append-only). */
  | { op: "putDecision"; decision: DecisionRecord }
  /** Unconditional: a new supply replaces the slot's record. */
  | { op: "putCredential"; credential: CredentialRecord }
  /** Unconditional and idempotent. */
  | { op: "deleteCredential"; planId: string; slot: string }
  /** Condition: the event does not exist (append-only). */
  | { op: "putAudit"; event: AuditEvent }
  /** Condition: no drop code with this ID exists. */
  | { op: "putDropCode"; code: DropCodeRecord }
  /** Condition: the drop code exists and has not expired at `now`. Deletes it (single use). */
  | { op: "takeDropCode"; id: string; now: number };

export type TransactResult =
  | { ok: true }
  /** `failed` is the index of an operation whose condition did not hold (-1 when unknown). */
  | { ok: false; failed: number };

export interface Store {
  /** Apply every operation or none. */
  transact(ops: readonly StoreOp[]): Promise<TransactResult>;
  getJob(id: string): Promise<JobRecord | null>;
  getLease(stack: string): Promise<LeaseRecord | null>;
  getStackState(stack: string): Promise<StackState | null>;
  /** The stack's queue in FIFO order, read consistently. */
  listQueue(stack: string, limit?: number): Promise<QueueEntry[]>;
  getPlan(id: string): Promise<PlanRecord | null>;
  /** IDs of the stack's plans in state `valid`, read consistently. */
  listValidPlans(stack: string): Promise<string[]>;
  getDecision(id: string): Promise<DecisionRecord | null>;
  /** The plan's decisions in `(at, id)` order. */
  listDecisions(planId: string): Promise<DecisionRecord[]>;
  /** The slot's record, or null when there is none or it expired at `now`. */
  getCredential(
    planId: string,
    slot: string,
    now: number,
  ): Promise<CredentialRecord | null>;
  /** A drop code by its ID (the code's SHA-256), or null when there is none or it expired. */
  getDropCode(id: string, now: number): Promise<DropCodeRecord | null>;
  /** The stack's audit events in `(at, id)` order, from after the `after` cursor. */
  listAudit(
    stack: string,
    options?: { after?: string; limit?: number },
  ): Promise<{ events: AuditEvent[]; next?: string }>;
  /** The runner's writer for one job. */
  runnerJournal(jobId: string): RunnerJournal;
  readRunnerRecords(jobId: string): Promise<RunnerRecords>;
  /**
   * Ask the runner of a job's phase to stop (S9, `RUN#<jobId>`): idempotent, the first request is
   * kept. Written by the `steps` role (an executor's `cancel`), read by the runner.
   */
  requestRunnerStop(jobId: string, request: RunnerStopRequest): Promise<void>;
  close?(): void | Promise<void>;
}

/** A store was called in a way the contract forbids (a bug in the caller, not a conflict). */
export class StoreUsageError extends Error {
  override name = "StoreUsageError";
}
/** A runner journal write conflicts with what is already recorded. */
export class RunnerJournalConflictError extends Error {
  override name = "RunnerJournalConflictError";
}

/** DynamoDB's `TransactWriteItems` limit; every adapter enforces the same. */
export const MAX_TRANSACTION_ITEMS = 100;
const POSITION_DIGITS = 15;

/** A queue key: the position (epoch ms, or 0 for an unlock job) and the job ID. */
export function queueKey(position: number, jobId: string): string {
  if (!Number.isSafeInteger(position) || position < 0)
    throw new StoreUsageError("queue position must be a non-negative integer");
  return `${String(position).padStart(POSITION_DIGITS, "0")}#${jobId}`;
}
/** The audit sort key `<ts>#<id>`, which is also the listing cursor. */
export function auditKey(at: number, id: string): string {
  if (!Number.isSafeInteger(at) || at < 0)
    throw new StoreUsageError("audit time must be a non-negative integer");
  return `${String(at).padStart(POSITION_DIGITS, "0")}#${id}`;
}
export const AUDIT_CURSOR = /^[0-9]{15}#[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const QUEUE_KEY = /^[0-9]{15}#[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function id(value: string, what: string): string {
  if (!RECORD_ID.test(value))
    throw new StoreUsageError(`invalid ${what} ${JSON.stringify(value)}`);
  return value;
}
function stack(value: string): string {
  if (!STACK_NAME_RULE.test(value))
    throw new StoreUsageError(`invalid stack name ${JSON.stringify(value)}`);
  return value;
}
function slot(value: string): string {
  if (!SLOT_ID.test(value))
    throw new StoreUsageError(`invalid slot ${JSON.stringify(value)}`);
  return value;
}
export const DROP_CODE_ID = /^[0-9a-f]{64}$/;
function dropCodeId(value: string): string {
  if (!DROP_CODE_ID.test(value))
    throw new StoreUsageError("a drop code's id is 64 hex digits");
  return value;
}
function time(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new StoreUsageError(`${what} must be a non-negative integer`);
}

/**
 * The logical items an operation touches. Adapters map them to their own keys; the list is how
 * `checkTransaction` refuses two operations on one item (DynamoDB refuses them too) and counts
 * the transaction's size.
 */
export function opItems(op: StoreOp): string[] {
  switch (op.op) {
    case "putJob":
    case "updateJob":
      stack(op.job.stack);
      return [`job/${id(op.job.id, "job id")}`];
    case "enqueue":
      if (!QUEUE_KEY.test(op.entry.key))
        throw new StoreUsageError("invalid queue key");
      id(op.entry.jobId, "job id");
      return [`stack/${stack(op.entry.stack)}/queue/${op.entry.key}`];
    case "dequeue":
      if (!QUEUE_KEY.test(op.key))
        throw new StoreUsageError("invalid queue key");
      return [`stack/${stack(op.stack)}/queue/${op.key}`];
    case "takeLease":
      if (op.fencingToken !== (op.expectedToken ?? 0) + 1)
        throw new StoreUsageError(
          "a new fencing token is the previous one plus 1",
        );
      time(op.expiresAt, "expiresAt");
      id(op.jobId, "job id");
      return [`stack/${stack(op.stack)}/lease`];
    case "releaseLease":
    case "checkLease":
      id(op.jobId, "job id");
      return [`stack/${stack(op.stack)}/lease`];
    case "reapLease":
      return [`stack/${stack(op.stack)}/lease`];
    case "putState":
      if (op.state.version !== op.expectedVersion + 1)
        throw new StoreUsageError("a stack state's version grows by 1");
      return [`stack/${stack(op.state.stack)}/state`];
    case "checkState":
      return [`stack/${stack(op.stack)}/state`];
    case "putPlan":
    case "updatePlan":
      if (op.op === "updatePlan" && op.plan.version !== op.expectedVersion + 1)
        throw new StoreUsageError("a plan's version grows by 1");
      return [
        `plan/${id(op.plan.id, "plan id")}`,
        `stack/${stack(op.plan.stack)}/plan/${op.plan.id}`,
      ];
    case "checkPlan":
      return [`plan/${id(op.planId, "plan id")}`];
    case "putDecision":
      stack(op.decision.stack);
      time(op.decision.at, "decision time");
      return [
        `approval/${id(op.decision.id, "decision id")}`,
        `plan/${id(op.decision.planId, "plan id")}/decision/${op.decision.id}`,
      ];
    case "putCredential":
      time(op.credential.expiresAt, "expiresAt");
      return [
        `cred/${id(op.credential.planId, "plan id")}/${slot(op.credential.slot)}`,
      ];
    case "deleteCredential":
      return [`cred/${id(op.planId, "plan id")}/${slot(op.slot)}`];
    case "putDropCode":
      dropCodeId(op.code.id);
      id(op.code.planId, "plan id");
      slot(op.code.slot);
      stack(op.code.stack);
      time(op.code.expiresAt, "expiresAt");
      return [`drop/${op.code.id}`];
    case "takeDropCode":
      time(op.now, "now");
      return [`drop/${dropCodeId(op.id)}`];
    case "putAudit":
      id(op.event.id, "audit event id");
      return [
        `audit/${stack(op.event.stack)}/${auditKey(op.event.at, op.event.id)}`,
      ];
  }
}

/** Refuse malformed transactions the same way in every adapter. */
export function checkTransaction(ops: readonly StoreOp[]): void {
  if (!ops.length)
    throw new StoreUsageError("a transaction needs an operation");
  const seen = new Set<string>();
  for (const op of ops)
    for (const item of opItems(op)) {
      if (seen.has(item))
        throw new StoreUsageError(
          `two operations on ${item} in one transaction`,
        );
      seen.add(item);
    }
  if (seen.size > MAX_TRANSACTION_ITEMS)
    throw new StoreUsageError(
      `a transaction touches at most ${MAX_TRANSACTION_ITEMS} items`,
    );
}

/** Check a runner journal's job ID and an artifact pointer before an adapter writes them. */
export function checkRunnerJobId(jobId: string): string {
  return id(jobId, "job id");
}
export function checkArtifactPointer(pointer: ArtifactPointerRecord): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(pointer.name))
    throw new StoreUsageError("invalid artifact name");
  if (!/^[0-9a-f]{64}$/.test(pointer.sha256))
    throw new StoreUsageError("an artifact's sha256 is 64 hex digits");
  time(pointer.size, "artifact size");
}
/** Check a runner's phase claim before an adapter writes it. */
export function checkRunnerStart(start: RunnerStartRecord): void {
  if (start.phase !== "plan" && start.phase !== "apply")
    throw new StoreUsageError("a start's phase is plan or apply");
  time(start.at, "start time");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(start.invocation))
    throw new StoreUsageError("invalid invocation id");
  if (start.deadlineAt !== undefined) time(start.deadlineAt, "start deadline");
}
/** Check a stop request before an adapter writes it. */
export function checkRunnerStop(request: RunnerStopRequest): void {
  if (request.phase !== "plan" && request.phase !== "apply")
    throw new StoreUsageError("a stop request's phase is plan or apply");
  time(request.at, "stop request time");
  if (typeof request.reason !== "string" || request.reason.length > 256)
    throw new StoreUsageError(
      "a stop request's reason is at most 256 characters",
    );
}
/** Whether two JSON values are equal (for the idempotent runner writes). */
export function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}
/** JSON with object keys sorted and `undefined` members dropped (digests of configuration). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value);
}
