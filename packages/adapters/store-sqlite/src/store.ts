import { DatabaseSync, type SQLInputValue } from "node:sqlite";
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
  type JobRecord,
  type JsonValue,
  type LeaseRecord,
  type PlanRecord,
  type QueueEntry,
  type RunnerJournal,
  RunnerJournalConflictError,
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

const SCHEMA_VERSION = "2";

/**
 * Tables mirror the DynamoDB items. Records are JSON in `data`; the columns beside it are the ones
 * conditions and listings read. Decisions and audit events are append-only, enforced by triggers.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS seifert_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, stack TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL,
  data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS queue (
  stack TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (stack, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS leases (
  stack TEXT PRIMARY KEY, fencing_token INTEGER NOT NULL, job_id TEXT, acquired_at INTEGER,
  expires_at INTEGER);
CREATE TABLE IF NOT EXISTS stack_states (
  stack TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY, stack TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL,
  data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS plans_valid ON plans (stack, id) WHERE state = 'valid';
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS decisions_by_plan ON decisions (plan_id, at, id);
CREATE TRIGGER IF NOT EXISTS decisions_no_update BEFORE UPDATE ON decisions
  BEGIN SELECT RAISE(ABORT, 'decisions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS decisions_no_delete BEFORE DELETE ON decisions
  BEGIN SELECT RAISE(ABORT, 'decisions are append-only'); END;
CREATE TABLE IF NOT EXISTS credentials (
  plan_id TEXT NOT NULL, slot TEXT NOT NULL, expires_at INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (plan_id, slot));
CREATE TABLE IF NOT EXISTS drop_codes (
  id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, data TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS audit (
  stack TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (stack, key)
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
  BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
  BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;
CREATE TABLE IF NOT EXISTS runner_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, kind TEXT NOT NULL,
  data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS runner_entries_by_job ON runner_entries (job_id, kind, seq);
CREATE TABLE IF NOT EXISTS runner_artifacts (
  job_id TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (job_id, name));
CREATE TABLE IF NOT EXISTS runner_reports (
  job_id TEXT NOT NULL, phase TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (job_id, phase));
CREATE TABLE IF NOT EXISTS runner_starts (
  job_id TEXT NOT NULL, phase TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (job_id, phase));
CREATE TABLE IF NOT EXISTS runner_stops (
  job_id TEXT NOT NULL, phase TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (job_id, phase));
`;

export interface SqliteStoreOptions {
  /** A file path, or `:memory:` for tests. */
  path: string;
  clock?: Clock;
  /** How long a writer waits for another process's write lock (ms). Default 5000. */
  busyTimeoutMs?: number;
}

type Row = Record<string, unknown>;
const json = (value: unknown) => JSON.stringify(value);
function parse<T>(row: Row | undefined): T | null {
  if (!row) return null;
  return JSON.parse(row.data as string) as T;
}

/**
 * The `Store` over `node:sqlite` (built into Node 22.13 and later without a flag, so within the
 * engines range). Every call is synchronous inside, so a `transact` runs its checks and writes in
 * one `BEGIN IMMEDIATE` transaction with no await in between; other processes on the same file
 * wait on SQLite's write lock.
 */
export class SqliteStore implements Store {
  private readonly db: DatabaseSync;
  private readonly clock: Clock;
  private open = true;

  constructor(options: SqliteStoreOptions) {
    this.db = new DatabaseSync(options.path);
    this.clock = options.clock ?? systemClock;
    this.db.exec(
      `PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5000)}`,
    );
    if (options.path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(SCHEMA);
      const row = this.get(
        "SELECT value FROM seifert_meta WHERE key = 'schema'",
      );
      if (!row)
        this.run(
          "INSERT INTO seifert_meta (key, value) VALUES ('schema', ?)",
          SCHEMA_VERSION,
        );
      else if (row.value !== SCHEMA_VERSION)
        throw new Error(
          `the SQLite store has schema ${String(row.value)}; this build expects ${SCHEMA_VERSION}`,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      this.db.close();
      throw error;
    }
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  private run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params);
  }

  private holds(op: StoreOp): boolean {
    switch (op.op) {
      case "putJob":
        return !this.get("SELECT 1 FROM jobs WHERE id = ?", op.job.id);
      case "updateJob":
        return !!this.get(
          "SELECT 1 FROM jobs WHERE id = ? AND status = ? AND version = ?",
          op.job.id,
          op.expected.status,
          op.expected.version,
        );
      case "enqueue":
        return !this.get(
          "SELECT 1 FROM queue WHERE stack = ? AND key = ?",
          op.entry.stack,
          op.entry.key,
        );
      case "dequeue":
        return !!this.get(
          "SELECT 1 FROM queue WHERE stack = ? AND key = ?",
          op.stack,
          op.key,
        );
      case "takeLease":
        return op.expectedToken === null
          ? !this.get("SELECT 1 FROM leases WHERE stack = ?", op.stack)
          : !!this.get(
              "SELECT 1 FROM leases WHERE stack = ? AND fencing_token = ? AND (job_id IS NULL OR expires_at < ?)",
              op.stack,
              op.expectedToken,
              op.now,
            );
      case "releaseLease":
      case "checkLease":
        return !!this.get(
          "SELECT 1 FROM leases WHERE stack = ? AND job_id = ? AND fencing_token = ? AND (? IS NULL OR expires_at > ?)",
          op.stack,
          op.jobId,
          op.fencingToken,
          op.unexpiredAt ?? null,
          op.unexpiredAt ?? null,
        );
      case "reapLease":
        return !!this.get(
          "SELECT 1 FROM leases WHERE stack = ? AND fencing_token = ? AND job_id IS NOT NULL AND expires_at < ?",
          op.stack,
          op.fencingToken,
          op.now,
        );
      case "putState":
      case "checkState": {
        const stack = op.op === "putState" ? op.state.stack : op.stack;
        const expected = op.op === "putState" ? op.expectedVersion : op.version;
        const row = this.get(
          "SELECT version FROM stack_states WHERE stack = ?",
          stack,
        );
        return ((row?.version as number | undefined) ?? 0) === expected;
      }
      case "putPlan":
        return !this.get("SELECT 1 FROM plans WHERE id = ?", op.plan.id);
      case "updatePlan":
        return !!this.get(
          "SELECT 1 FROM plans WHERE id = ? AND version = ?",
          op.plan.id,
          op.expectedVersion,
        );
      case "checkPlan":
        return !!this.get(
          "SELECT 1 FROM plans WHERE id = ? AND version = ?",
          op.planId,
          op.version,
        );
      case "putDecision":
        return !this.get(
          "SELECT 1 FROM decisions WHERE id = ?",
          op.decision.id,
        );
      case "putCredential":
      case "deleteCredential":
        return true;
      case "putDropCode":
        return !this.get("SELECT 1 FROM drop_codes WHERE id = ?", op.code.id);
      case "takeDropCode":
        return !!this.get(
          "SELECT 1 FROM drop_codes WHERE id = ? AND expires_at > ?",
          op.id,
          op.now,
        );
      case "putAudit":
        return !this.get(
          "SELECT 1 FROM audit WHERE stack = ? AND key = ?",
          op.event.stack,
          auditKey(op.event.at, op.event.id),
        );
    }
  }

  private perform(op: StoreOp): void {
    switch (op.op) {
      case "putJob":
        this.run(
          "INSERT INTO jobs (id, stack, status, version, data) VALUES (?, ?, ?, ?, ?)",
          op.job.id,
          op.job.stack,
          op.job.status,
          op.job.version,
          json(op.job),
        );
        return;
      case "updateJob":
        this.run(
          "UPDATE jobs SET status = ?, version = ?, data = ? WHERE id = ?",
          op.job.status,
          op.job.version,
          json(op.job),
          op.job.id,
        );
        return;
      case "enqueue":
        this.run(
          "INSERT INTO queue (stack, key, data) VALUES (?, ?, ?)",
          op.entry.stack,
          op.entry.key,
          json(op.entry),
        );
        return;
      case "dequeue":
        this.run(
          "DELETE FROM queue WHERE stack = ? AND key = ?",
          op.stack,
          op.key,
        );
        return;
      case "takeLease":
        this.run(
          `INSERT INTO leases (stack, fencing_token, job_id, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (stack) DO UPDATE SET fencing_token = excluded.fencing_token, job_id = excluded.job_id,
             acquired_at = excluded.acquired_at, expires_at = excluded.expires_at`,
          op.stack,
          op.fencingToken,
          op.jobId,
          op.acquiredAt,
          op.expiresAt,
        );
        return;
      case "releaseLease":
      case "reapLease":
        this.run(
          "UPDATE leases SET job_id = NULL, acquired_at = NULL, expires_at = NULL WHERE stack = ?",
          op.stack,
        );
        return;
      case "putState":
        this.run(
          `INSERT INTO stack_states (stack, version, data) VALUES (?, ?, ?)
           ON CONFLICT (stack) DO UPDATE SET version = excluded.version, data = excluded.data`,
          op.state.stack,
          op.state.version,
          json(op.state),
        );
        return;
      case "putPlan":
        this.run(
          "INSERT INTO plans (id, stack, state, version, data) VALUES (?, ?, ?, ?, ?)",
          op.plan.id,
          op.plan.stack,
          op.plan.state,
          op.plan.version,
          json(op.plan),
        );
        return;
      case "updatePlan":
        this.run(
          "UPDATE plans SET state = ?, version = ?, data = ? WHERE id = ?",
          op.plan.state,
          op.plan.version,
          json(op.plan),
          op.plan.id,
        );
        return;
      case "putDecision":
        this.run(
          "INSERT INTO decisions (id, plan_id, at, data) VALUES (?, ?, ?, ?)",
          op.decision.id,
          op.decision.planId,
          op.decision.at,
          json(op.decision),
        );
        return;
      case "putCredential":
        this.run(
          `INSERT INTO credentials (plan_id, slot, expires_at, data) VALUES (?, ?, ?, ?)
           ON CONFLICT (plan_id, slot) DO UPDATE SET expires_at = excluded.expires_at, data = excluded.data`,
          op.credential.planId,
          op.credential.slot,
          op.credential.expiresAt,
          json(op.credential),
        );
        return;
      case "putDropCode":
        this.run(
          "INSERT INTO drop_codes (id, expires_at, data) VALUES (?, ?, ?)",
          op.code.id,
          op.code.expiresAt,
          json(op.code),
        );
        return;
      case "takeDropCode":
        this.run("DELETE FROM drop_codes WHERE id = ?", op.id);
        return;
      case "deleteCredential":
        this.run(
          "DELETE FROM credentials WHERE plan_id = ? AND slot = ?",
          op.planId,
          op.slot,
        );
        return;
      case "putAudit":
        this.run(
          "INSERT INTO audit (stack, key, data) VALUES (?, ?, ?)",
          op.event.stack,
          auditKey(op.event.at, op.event.id),
          json(op.event),
        );
        return;
      case "checkLease":
      case "checkState":
      case "checkPlan":
        return;
    }
  }

  /** Run a write transaction synchronously; nothing else in this process can interleave. */
  private writing<T>(body: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      // `isTransaction` is missing from Node 23.6 to 23.11, so roll back unconditionally.
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* the failure already ended the transaction */
      }
      throw error;
    }
  }

  async transact(ops: readonly StoreOp[]): Promise<TransactResult> {
    checkTransaction(ops);
    return this.writing(() => {
      const failed = ops.findIndex((op) => !this.holds(op));
      if (failed !== -1) return { ok: false as const, failed };
      for (const op of ops) this.perform(op);
      // The TTL's counterpart: expired credential records are never read, and are dropped here.
      if (ops.some((op) => op.op === "putDropCode"))
        this.run(
          "DELETE FROM drop_codes WHERE expires_at <= ?",
          this.clock.now(),
        );
      if (ops.some((op) => op.op === "putCredential"))
        this.run(
          "DELETE FROM credentials WHERE expires_at <= ?",
          this.clock.now(),
        );
      return { ok: true as const };
    });
  }

  async getJob(id: string) {
    return parse<JobRecord>(this.get("SELECT data FROM jobs WHERE id = ?", id));
  }
  async getLease(stack: string): Promise<LeaseRecord | null> {
    const row = this.get("SELECT * FROM leases WHERE stack = ?", stack);
    if (!row) return null;
    return {
      stack,
      fencingToken: Number(row.fencing_token),
      ...(row.job_id === null
        ? {}
        : {
            holder: {
              jobId: row.job_id as string,
              acquiredAt: Number(row.acquired_at),
              expiresAt: Number(row.expires_at),
            },
          }),
    };
  }
  async getStackState(stack: string) {
    return parse<StackState>(
      this.get("SELECT data FROM stack_states WHERE stack = ?", stack),
    );
  }
  async listQueue(stack: string, limit?: number) {
    const rows =
      limit === undefined
        ? this.all("SELECT data FROM queue WHERE stack = ? ORDER BY key", stack)
        : this.all(
            "SELECT data FROM queue WHERE stack = ? ORDER BY key LIMIT ?",
            stack,
            limit,
          );
    return rows.map((row) => parse<QueueEntry>(row) as QueueEntry);
  }
  async getPlan(id: string) {
    return parse<PlanRecord>(
      this.get("SELECT data FROM plans WHERE id = ?", id),
    );
  }
  async listValidPlans(stack: string) {
    return this.all(
      "SELECT id FROM plans WHERE stack = ? AND state = 'valid' ORDER BY id",
      stack,
    ).map((row) => row.id as string);
  }
  async getDecision(id: string) {
    return parse<DecisionRecord>(
      this.get("SELECT data FROM decisions WHERE id = ?", id),
    );
  }
  async listDecisions(planId: string) {
    return this.all(
      "SELECT data FROM decisions WHERE plan_id = ? ORDER BY at, id",
      planId,
    ).map((row) => parse<DecisionRecord>(row) as DecisionRecord);
  }
  async getDropCode(id: string, now: number) {
    return parse<DropCodeRecord>(
      this.get(
        "SELECT data FROM drop_codes WHERE id = ? AND expires_at > ?",
        id,
        now,
      ),
    );
  }
  async getCredential(planId: string, slot: string, now: number) {
    return parse<CredentialRecord>(
      this.get(
        "SELECT data FROM credentials WHERE plan_id = ? AND slot = ? AND expires_at > ?",
        planId,
        slot,
        now,
      ),
    );
  }
  async listAudit(
    stack: string,
    options: { after?: string; limit?: number } = {},
  ) {
    if (options.after !== undefined && !AUDIT_CURSOR.test(options.after))
      throw new StoreUsageError("invalid audit cursor");
    const limit = options.limit ?? 100;
    const rows = this.all(
      "SELECT key, data FROM audit WHERE stack = ? AND key > ? ORDER BY key LIMIT ?",
      stack,
      options.after ?? "",
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const events = page.map((row) => parse<AuditEvent>(row) as AuditEvent);
    return rows.length > limit
      ? { events, next: page[page.length - 1]?.key as string }
      : { events };
  }

  runnerJournal(jobId: string): RunnerJournal {
    checkRunnerJobId(jobId);
    const append = (kind: "progress" | "warning", data: unknown) =>
      this.writing(() =>
        this.run(
          "INSERT INTO runner_entries (job_id, kind, data) VALUES (?, ?, ?)",
          jobId,
          kind,
          json(data),
        ),
      );
    const once = (table: string, key: string, value: unknown, what: string) =>
      this.writing(() => {
        const params: SQLInputValue[] = [jobId, key];
        const where =
          table === "runner_artifacts"
            ? "job_id = ? AND name = ?"
            : "job_id = ? AND phase = ?";
        const existing = this.get(
          `SELECT data FROM ${table} WHERE ${where}`,
          ...params,
        );
        if (existing) {
          if (!sameJson(JSON.parse(existing.data as string), value))
            throw new RunnerJournalConflictError(
              `${what} is already recorded differently`,
            );
          return;
        }
        this.run(
          `INSERT INTO ${table} (job_id, ${table === "runner_artifacts" ? "name" : "phase"}, data) VALUES (?, ?, ?)`,
          jobId,
          key,
          json(value),
        );
      });
    return {
      jobId,
      progress: async (event) =>
        append("progress", {
          at: this.clock.now(),
          step: event.step,
          message: event.message,
        }),
      warning: async (warning: JsonValue) => append("warning", warning),
      artifact: async (pointer: ArtifactPointerRecord) => {
        checkArtifactPointer(pointer);
        once(
          "runner_artifacts",
          pointer.name,
          pointer,
          `artifact ${pointer.name}`,
        );
      },
      report: async (report: RunnerReportRecord) =>
        once(
          "runner_reports",
          report.phase === "apply" ? "apply" : "plan",
          report,
          `the job's ${report.phase} report`,
        ),
      started: async (start: RunnerStartRecord) => {
        checkRunnerStart(start);
        once(
          "runner_starts",
          start.phase,
          start,
          `the job's ${start.phase} phase claim`,
        );
      },
    };
  }

  async requestRunnerStop(
    jobId: string,
    request: RunnerStopRequest,
  ): Promise<void> {
    checkRunnerJobId(jobId);
    checkRunnerStop(request);
    this.writing(() =>
      this.run(
        "INSERT OR IGNORE INTO runner_stops (job_id, phase, data) VALUES (?, ?, ?)",
        jobId,
        request.phase,
        json(request),
      ),
    );
  }

  async readRunnerRecords(jobId: string): Promise<RunnerRecords> {
    const entries = this.all(
      "SELECT kind, data FROM runner_entries WHERE job_id = ? ORDER BY seq",
      jobId,
    );
    const reports: RunnerRecords["reports"] = {};
    for (const row of this.all(
      "SELECT phase, data FROM runner_reports WHERE job_id = ?",
      jobId,
    ))
      reports[row.phase === "apply" ? "apply" : "plan"] =
        parse<RunnerReportRecord>(row) as RunnerReportRecord;
    return {
      progress: entries
        .filter((e) => e.kind === "progress")
        .map(
          (e) =>
            parse<RunnerRecords["progress"][number]>(
              e,
            ) as RunnerRecords["progress"][number],
        ),
      warnings: entries
        .filter((e) => e.kind === "warning")
        .map((e) => parse(e) as JsonValue),
      artifacts: this.all(
        "SELECT data FROM runner_artifacts WHERE job_id = ? ORDER BY name",
        jobId,
      ).map(
        (row) => parse<ArtifactPointerRecord>(row) as ArtifactPointerRecord,
      ),
      reports,
      ...this.byPhase<RunnerStartRecord>("runner_starts", "starts", jobId),
      ...this.byPhase<RunnerStopRequest>("runner_stops", "stops", jobId),
    };
  }

  private byPhase<T>(
    table: "runner_starts" | "runner_stops",
    key: "starts" | "stops",
    jobId: string,
  ): Record<string, Partial<Record<"plan" | "apply", T>>> {
    const found: Partial<Record<"plan" | "apply", T>> = {};
    for (const row of this.all(
      `SELECT phase, data FROM ${table} WHERE job_id = ?`,
      jobId,
    ))
      if (row.phase === "plan" || row.phase === "apply")
        found[row.phase] = parse<T>(row) as T;
    return Object.keys(found).length ? { [key]: found } : {};
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.db.close();
  }
}
