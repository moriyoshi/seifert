/**
 * The job state machine (ARCHITECTURE.md, "Jobs, queueing and concurrency"). Transitions are data;
 * `transition` is pure and enforces compare-and-set on `(status, version)` and, while the job holds
 * the stack lease, the fencing token. Persisting the result with a conditional write is the store's
 * job (S4).
 */

export const JOB_STATUSES = [
  "QUEUED",
  "WAITING_LEASE",
  "STARTING",
  "RUNNING",
  "PLANNED",
  "AWAITING_APPROVAL",
  "AWAITING_CREDENTIALS",
  "ARMED",
  "SUCCEEDED",
  "FAILED",
  "PRECONDITION_FAILED",
  "TIMED_OUT",
  "CANCELLED",
  "STALE",
  "REJECTED",
  "APPROVAL_EXPIRED",
  "CREDENTIALS_EXPIRED",
  "NO_APPLICABLE_CHANGES",
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

export const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set([
  "SUCCEEDED",
  "FAILED",
  "PRECONDITION_FAILED",
  "TIMED_OUT",
  "CANCELLED",
  "STALE",
  "REJECTED",
  "APPROVAL_EXPIRED",
  "CREDENTIALS_EXPIRED",
  "NO_APPLICABLE_CHANGES",
]);

/** Statuses in which the job holds the stack lease. */
export const LEASED_STATUSES: ReadonlySet<JobStatus> = new Set([
  "STARTING",
  "RUNNING",
]);

/**
 * `plan` jobs end at `ARMED` and close as `SUCCEEDED` when an `apply` job applies them. `auto`
 * jobs continue from `ARMED` into an apply phase of their own. `unlock` is the force-unlock job
 * that clears a stack's `NEEDS_ATTENTION`: it runs in the apply phase, takes the lease like an
 * apply and succeeds through `apply.completed`.
 */
export type JobKind = "plan" | "apply" | "auto" | "unlock";
export const JOB_KINDS: readonly JobKind[] = [
  "plan",
  "apply",
  "auto",
  "unlock",
];
export type JobPhase = "plan" | "apply";

export interface Job {
  id: string;
  kind: JobKind;
  phase: JobPhase;
  status: JobStatus;
  version: number;
  /** The fencing token of the lease the job holds or last held. */
  fencingToken?: number;
}

export type JobEvent =
  | { type: "lease.wait" }
  | { type: "lease.acquired"; fencingToken: number }
  | { type: "executor.started"; fencingToken: number }
  | { type: "plan.completed"; fencingToken: number }
  | { type: "plan.noApplicableChanges"; fencingToken: number }
  | { type: "apply.completed"; fencingToken: number }
  | { type: "precondition.failed"; fencingToken: number }
  | { type: "timed.out"; fencingToken?: number }
  | { type: "failed"; fencingToken?: number }
  | { type: "cancelled"; fencingToken?: number }
  | { type: "gate.opened" }
  | { type: "approval.met" }
  | { type: "approval.rejected" }
  | { type: "approval.expired" }
  | { type: "credentials.met" }
  | { type: "credentials.expired" }
  | { type: "stale" }
  | { type: "apply.queued" }
  | { type: "plan.applied" };

export type JobEventType = JobEvent["type"];

interface Rule {
  from: readonly JobStatus[];
  to: JobStatus;
  /** Only for jobs of these kinds and phases. */
  kinds?: readonly JobKind[];
  phase?: JobPhase;
  /** Moves the job into this phase. */
  setPhase?: JobPhase;
}

const NON_TERMINAL = JOB_STATUSES.filter((s) => !TERMINAL_STATUSES.has(s));
const GATED: readonly JobStatus[] = [
  "PLANNED",
  "AWAITING_APPROVAL",
  "AWAITING_CREDENTIALS",
  "ARMED",
];

/** Every allowed transition, by event. */
export const JOB_TRANSITIONS: Readonly<Record<JobEventType, readonly Rule[]>> =
  {
    "lease.wait": [{ from: ["QUEUED"], to: "WAITING_LEASE" }],
    "lease.acquired": [{ from: ["WAITING_LEASE"], to: "STARTING" }],
    "executor.started": [{ from: ["STARTING"], to: "RUNNING" }],
    "plan.completed": [
      {
        from: ["RUNNING"],
        to: "PLANNED",
        kinds: ["plan", "auto"],
        phase: "plan",
      },
    ],
    "plan.noApplicableChanges": [
      {
        from: ["RUNNING"],
        to: "NO_APPLICABLE_CHANGES",
        kinds: ["plan", "auto"],
        phase: "plan",
      },
    ],
    "apply.completed": [
      {
        from: ["RUNNING"],
        to: "SUCCEEDED",
        kinds: ["apply", "auto", "unlock"],
        phase: "apply",
      },
    ],
    "precondition.failed": [
      { from: ["STARTING", "RUNNING"], to: "PRECONDITION_FAILED" },
    ],
    "timed.out": [
      {
        from: ["QUEUED", "WAITING_LEASE", "STARTING", "RUNNING"],
        to: "TIMED_OUT",
      },
    ],
    failed: [{ from: NON_TERMINAL, to: "FAILED" }],
    cancelled: [{ from: NON_TERMINAL, to: "CANCELLED" }],
    "gate.opened": [
      { from: ["PLANNED"], to: "AWAITING_APPROVAL", kinds: ["plan", "auto"] },
    ],
    "approval.met": [
      {
        from: ["PLANNED", "AWAITING_APPROVAL"],
        to: "AWAITING_CREDENTIALS",
        kinds: ["plan", "auto"],
      },
    ],
    "approval.rejected": [{ from: ["AWAITING_APPROVAL"], to: "REJECTED" }],
    "approval.expired": [
      { from: ["AWAITING_APPROVAL"], to: "APPROVAL_EXPIRED" },
    ],
    "credentials.met": [
      { from: ["AWAITING_CREDENTIALS"], to: "ARMED", kinds: ["plan", "auto"] },
    ],
    "credentials.expired": [
      { from: ["AWAITING_CREDENTIALS", "ARMED"], to: "CREDENTIALS_EXPIRED" },
      {
        from: ["QUEUED", "WAITING_LEASE"],
        to: "CREDENTIALS_EXPIRED",
        kinds: ["apply", "auto"],
        phase: "apply",
      },
    ],
    stale: [
      { from: GATED, to: "STALE", kinds: ["plan", "auto"], phase: "plan" },
      {
        from: ["QUEUED", "WAITING_LEASE"],
        to: "STALE",
        kinds: ["apply", "auto"],
        phase: "apply",
      },
    ],
    "apply.queued": [
      {
        from: ["ARMED"],
        to: "WAITING_LEASE",
        kinds: ["auto"],
        setPhase: "apply",
      },
    ],
    "plan.applied": [{ from: ["ARMED"], to: "SUCCEEDED", kinds: ["plan"] }],
  };

export interface Expectation {
  status: JobStatus;
  version: number;
}

export type TransitionResult =
  | { ok: true; job: Job }
  | {
      ok: false;
      reason: "conflict" | "terminal" | "invalid" | "fenced";
      message: string;
    };

/**
 * Events that always carry the current lease's fencing token: the success path of a leased job.
 * A store refuses them unless the stack's lease is still held, unexpired, with that token.
 * Terminal events (`failed`, `timed.out`, `cancelled`) may carry the token but must still land
 * after the lease is lost, so the orchestrator can close a job whose runner died.
 */
export const FENCED_EVENTS: ReadonlySet<JobEventType> = new Set([
  "executor.started",
  "plan.completed",
  "plan.noApplicableChanges",
  "apply.completed",
  "precondition.failed",
]);

function apply(job: Job, rule: Rule): Job {
  return {
    ...job,
    status: rule.to,
    version: job.version + 1,
    phase: rule.setPhase ?? job.phase,
  };
}

function matches(job: Job, rule: Rule): boolean {
  return (
    rule.from.includes(job.status) &&
    (!rule.kinds || rule.kinds.includes(job.kind)) &&
    (!rule.phase || rule.phase === job.phase)
  );
}

/**
 * Apply an event to a job. `expected` is what the caller read: a different status or version is a
 * conflict (someone else moved the job). While the job holds the lease, events that carry a fencing
 * token must carry the current one; a lease acquisition must carry a newer token.
 */
export function transition(
  job: Job,
  expected: Expectation,
  event: JobEvent,
): TransitionResult {
  if (job.status !== expected.status || job.version !== expected.version)
    return {
      ok: false,
      reason: "conflict",
      message: `expected ${expected.status}@${expected.version}, found ${job.status}@${job.version}`,
    };
  if (TERMINAL_STATUSES.has(job.status))
    return {
      ok: false,
      reason: "terminal",
      message: `job ${job.id} is already ${job.status}`,
    };
  const token = "fencingToken" in event ? event.fencingToken : undefined;
  if (event.type === "lease.acquired") {
    if (
      job.fencingToken !== undefined &&
      event.fencingToken <= job.fencingToken
    )
      return {
        ok: false,
        reason: "fenced",
        message: `fencing token ${event.fencingToken} is not newer than ${job.fencingToken}`,
      };
  } else if (
    (FENCED_EVENTS.has(event.type) ||
      (token !== undefined && LEASED_STATUSES.has(job.status))) &&
    token !== job.fencingToken
  )
    return {
      ok: false,
      reason: "fenced",
      message: `fencing token ${String(token)} does not match the lease's ${String(job.fencingToken)}`,
    };
  const rule = JOB_TRANSITIONS[event.type].find((r) => matches(job, r));
  if (!rule)
    return {
      ok: false,
      reason: "invalid",
      message: `${event.type} is not allowed for a ${job.kind} job (${job.phase} phase) in ${job.status}`,
    };
  const next = apply(job, rule);
  if (event.type === "lease.acquired") next.fencingToken = event.fencingToken;
  return { ok: true, job: next };
}

/** A new job, as submitted. */
export function newJob(id: string, kind: JobKind): Job {
  return {
    id,
    kind,
    phase: kind === "apply" || kind === "unlock" ? "apply" : "plan",
    status: "QUEUED",
    version: 0,
  };
}

export function holdsLease(job: Job): boolean {
  return LEASED_STATUSES.has(job.status);
}
