import {
  type ArtifactPointerRecord,
  AUDIT_CURSOR,
  type AuditEvent,
  auditKey,
  type Clock,
  type CredentialRecord,
  checkArtifactPointer,
  checkRunnerJobId,
  checkRunnerStart,
  checkRunnerStop,
  checkTransaction,
  type DecisionRecord,
  type DropCodeRecord,
  type JobPhase,
  type JobRecord,
  type JsonValue,
  type LeaseRecord,
  type PlanRecord,
  type QueueEntry,
  type RunnerJournal,
  RunnerJournalConflictError,
  type RunnerProgressRecord,
  type RunnerRecords,
  type RunnerReportRecord,
  type RunnerStartRecord,
  type RunnerStopRequest,
  type StackState,
  type Store,
  type StoreOp,
  StoreUsageError,
  sameJson,
  systemClock,
  type TransactResult,
} from "@moriyoshi/seifert-core";

export interface MemoryStoreOptions {
  /**
   * Awaited before every call, so concurrent callers interleave between calls. The default
   * yields a random number of macrotask turns (0 to 2).
   */
  pause?: () => Promise<void>;
  /** For the runner journal's timestamps. */
  clock?: Clock;
}

interface RunnerState {
  progress: RunnerProgressRecord[];
  warnings: JsonValue[];
  artifacts: Map<string, ArtifactPointerRecord>;
  reports: Partial<Record<JobPhase, RunnerReportRecord>>;
  starts: Partial<Record<JobPhase, RunnerStartRecord>>;
  stops: Partial<Record<JobPhase, RunnerStopRequest>>;
}

const copy = <T>(value: T): T => structuredClone(value);
const defaultPause = () =>
  new Promise<void>((resolve) => {
    const turns = Math.floor(Math.random() * 3);
    const next = (left: number) =>
      left === 0 ? resolve() : setTimeout(() => next(left - 1), 0);
    next(turns);
  });

/**
 * The reference `Store`: plain maps, each `transact` checked and applied without an await in
 * between, so it is atomic. It is a test fake, not an adapter: the contract suite runs against it
 * to show the suite's expectations are satisfiable, and core tests use it.
 */
export class MemoryStore implements Store {
  private readonly pause: () => Promise<void>;
  private readonly clock: Clock;
  readonly jobs = new Map<string, JobRecord>();
  readonly leases = new Map<string, LeaseRecord>();
  readonly states = new Map<string, StackState>();
  readonly queues = new Map<string, Map<string, QueueEntry>>();
  readonly plans = new Map<string, PlanRecord>();
  readonly decisions = new Map<string, DecisionRecord>();
  readonly credentials = new Map<string, CredentialRecord>();
  readonly dropCodes = new Map<string, DropCodeRecord>();
  readonly audit = new Map<string, Map<string, AuditEvent>>();
  readonly runner = new Map<string, RunnerState>();

  constructor(options: MemoryStoreOptions = {}) {
    this.pause = options.pause ?? defaultPause;
    this.clock = options.clock ?? systemClock;
  }

  private queue(stack: string): Map<string, QueueEntry> {
    let queue = this.queues.get(stack);
    if (!queue) {
      queue = new Map();
      this.queues.set(stack, queue);
    }
    return queue;
  }

  /** Whether the operation's condition holds now. */
  protected holds(op: StoreOp): boolean {
    switch (op.op) {
      case "putJob":
        return !this.jobs.has(op.job.id);
      case "updateJob": {
        const job = this.jobs.get(op.job.id);
        return (
          job !== undefined &&
          job.status === op.expected.status &&
          job.version === op.expected.version
        );
      }
      case "enqueue":
        return !this.queue(op.entry.stack).has(op.entry.key);
      case "dequeue":
        return this.queue(op.stack).has(op.key);
      case "takeLease": {
        const lease = this.leases.get(op.stack);
        if (op.expectedToken === null) return lease === undefined;
        return (
          lease !== undefined &&
          lease.fencingToken === op.expectedToken &&
          (lease.holder === undefined || lease.holder.expiresAt < op.now)
        );
      }
      case "releaseLease":
      case "checkLease": {
        const holder = this.leases.get(op.stack);
        return (
          holder?.holder?.jobId === op.jobId &&
          holder.fencingToken === op.fencingToken &&
          (op.unexpiredAt === undefined ||
            holder.holder.expiresAt > op.unexpiredAt)
        );
      }
      case "reapLease": {
        const lease = this.leases.get(op.stack);
        return (
          lease?.holder !== undefined &&
          lease.fencingToken === op.fencingToken &&
          lease.holder.expiresAt < op.now
        );
      }
      case "putState":
        return (
          (this.states.get(op.state.stack)?.version ?? 0) === op.expectedVersion
        );
      case "checkState":
        return (this.states.get(op.stack)?.version ?? 0) === op.version;
      case "putPlan":
        return !this.plans.has(op.plan.id);
      case "updatePlan":
        return this.plans.get(op.plan.id)?.version === op.expectedVersion;
      case "checkPlan":
        return this.plans.get(op.planId)?.version === op.version;
      case "putDecision":
        return !this.decisions.has(op.decision.id);
      case "putCredential":
      case "deleteCredential":
        return true;
      case "putDropCode":
        return !this.dropCodes.has(op.code.id);
      case "takeDropCode": {
        const code = this.dropCodes.get(op.id);
        return code !== undefined && code.expiresAt > op.now;
      }
      case "putAudit":
        return !this.audit
          .get(op.event.stack)
          ?.has(auditKey(op.event.at, op.event.id));
    }
  }

  protected perform(op: StoreOp): void {
    switch (op.op) {
      case "putJob":
      case "updateJob":
        this.jobs.set(op.job.id, copy(op.job));
        return;
      case "enqueue":
        this.queue(op.entry.stack).set(op.entry.key, copy(op.entry));
        return;
      case "dequeue":
        this.queue(op.stack).delete(op.key);
        return;
      case "takeLease":
        this.leases.set(op.stack, {
          stack: op.stack,
          fencingToken: op.fencingToken,
          holder: {
            jobId: op.jobId,
            acquiredAt: op.acquiredAt,
            expiresAt: op.expiresAt,
          },
        });
        return;
      case "releaseLease":
      case "reapLease": {
        const lease = this.leases.get(op.stack) as LeaseRecord;
        this.leases.set(op.stack, {
          stack: op.stack,
          fencingToken: lease.fencingToken,
        });
        return;
      }
      case "putState":
        this.states.set(op.state.stack, copy(op.state));
        return;
      case "putPlan":
      case "updatePlan":
        this.plans.set(op.plan.id, copy(op.plan));
        return;
      case "putDecision":
        this.decisions.set(op.decision.id, copy(op.decision));
        return;
      case "putCredential":
        this.credentials.set(
          `${op.credential.planId}/${op.credential.slot}`,
          copy(op.credential),
        );
        return;
      case "deleteCredential":
        this.credentials.delete(`${op.planId}/${op.slot}`);
        return;
      case "putDropCode":
        this.dropCodes.set(op.code.id, copy(op.code));
        return;
      case "takeDropCode":
        this.dropCodes.delete(op.id);
        return;
      case "putAudit": {
        let events = this.audit.get(op.event.stack);
        if (!events) {
          events = new Map();
          this.audit.set(op.event.stack, events);
        }
        events.set(auditKey(op.event.at, op.event.id), copy(op.event));
        return;
      }
      case "checkLease":
      case "checkState":
      case "checkPlan":
        return;
    }
  }

  async transact(ops: readonly StoreOp[]): Promise<TransactResult> {
    checkTransaction(ops);
    await this.pause();
    const failed = ops.findIndex((op) => !this.holds(op));
    if (failed !== -1) return { ok: false, failed };
    for (const op of ops) this.perform(op);
    return { ok: true };
  }

  async getJob(id: string) {
    await this.pause();
    return copy(this.jobs.get(id) ?? null);
  }
  async getLease(stack: string) {
    await this.pause();
    return copy(this.leases.get(stack) ?? null);
  }
  async getStackState(stack: string) {
    await this.pause();
    return copy(this.states.get(stack) ?? null);
  }
  async listQueue(stack: string, limit?: number) {
    await this.pause();
    const entries = [...this.queue(stack).values()].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    );
    return copy(limit === undefined ? entries : entries.slice(0, limit));
  }
  async getPlan(id: string) {
    await this.pause();
    return copy(this.plans.get(id) ?? null);
  }
  async listValidPlans(stack: string) {
    await this.pause();
    return [...this.plans.values()]
      .filter((plan) => plan.stack === stack && plan.state === "valid")
      .map((plan) => plan.id)
      .sort();
  }
  async getDecision(id: string) {
    await this.pause();
    return copy(this.decisions.get(id) ?? null);
  }
  async listDecisions(planId: string) {
    await this.pause();
    return copy(
      [...this.decisions.values()]
        .filter((decision) => decision.planId === planId)
        .sort((a, b) =>
          a.at !== b.at ? a.at - b.at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        ),
    );
  }
  async getDropCode(id: string, now: number) {
    await this.pause();
    const record = this.dropCodes.get(id);
    return record && record.expiresAt > now ? copy(record) : null;
  }
  async getCredential(planId: string, slot: string, now: number) {
    await this.pause();
    const record = this.credentials.get(`${planId}/${slot}`);
    return record && record.expiresAt > now ? copy(record) : null;
  }
  async listAudit(
    stack: string,
    options: { after?: string; limit?: number } = {},
  ) {
    await this.pause();
    if (options.after !== undefined && !AUDIT_CURSOR.test(options.after))
      throw new StoreUsageError("invalid audit cursor");
    const limit = options.limit ?? 100;
    const keys = [...(this.audit.get(stack)?.keys() ?? [])]
      .sort()
      .filter((key) => options.after === undefined || key > options.after);
    const page = keys.slice(0, limit);
    const events = page.map((key) =>
      copy(this.audit.get(stack)?.get(key) as AuditEvent),
    );
    return keys.length > limit
      ? { events, next: page[page.length - 1] as string }
      : { events };
  }

  private runnerState(jobId: string): RunnerState {
    let state = this.runner.get(jobId);
    if (!state) {
      state = {
        progress: [],
        warnings: [],
        artifacts: new Map(),
        reports: {},
        starts: {},
        stops: {},
      };
      this.runner.set(jobId, state);
    }
    return state;
  }

  runnerJournal(jobId: string): RunnerJournal {
    checkRunnerJobId(jobId);
    return {
      jobId,
      progress: async (event) => {
        await this.pause();
        this.runnerState(jobId).progress.push({
          at: this.clock.now(),
          step: event.step,
          message: event.message,
        });
      },
      warning: async (warning) => {
        await this.pause();
        this.runnerState(jobId).warnings.push(copy(warning));
      },
      artifact: async (pointer) => {
        checkArtifactPointer(pointer);
        await this.pause();
        const artifacts = this.runnerState(jobId).artifacts;
        const existing = artifacts.get(pointer.name);
        if (existing && !sameJson(existing, pointer))
          throw new RunnerJournalConflictError(
            `artifact ${pointer.name} is already recorded differently`,
          );
        artifacts.set(pointer.name, copy(pointer));
      },
      report: async (report) => {
        await this.pause();
        const state = this.runnerState(jobId);
        const existing = state.reports[report.phase];
        if (existing && !sameJson(existing, report))
          throw new RunnerJournalConflictError(
            `the job's ${report.phase} report is already recorded`,
          );
        state.reports[report.phase] = copy(report);
      },
      started: async (start) => {
        checkRunnerStart(start);
        await this.pause();
        const state = this.runnerState(jobId);
        const existing = state.starts[start.phase];
        if (existing && !sameJson(existing, start))
          throw new RunnerJournalConflictError(
            `the job's ${start.phase} phase is already claimed`,
          );
        state.starts[start.phase] = copy(start);
      },
    };
  }

  async requestRunnerStop(
    jobId: string,
    request: RunnerStopRequest,
  ): Promise<void> {
    checkRunnerJobId(jobId);
    checkRunnerStop(request);
    await this.pause();
    const state = this.runnerState(jobId);
    state.stops[request.phase] ??= copy(request);
  }

  async readRunnerRecords(jobId: string): Promise<RunnerRecords> {
    await this.pause();
    const state = this.runner.get(jobId);
    if (!state)
      return { progress: [], warnings: [], artifacts: [], reports: {} };
    return copy({
      progress: state.progress,
      warnings: state.warnings,
      artifacts: [...state.artifacts.values()].sort((a, b) =>
        a.name < b.name ? -1 : 1,
      ),
      reports: state.reports,
      ...(Object.keys(state.starts).length ? { starts: state.starts } : {}),
      ...(Object.keys(state.stops).length ? { stops: state.stops } : {}),
    });
  }
}
