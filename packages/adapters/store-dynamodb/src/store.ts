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
import {
  assertItemSize,
  type DynamoClient,
  type Item,
  n,
  num,
  s,
  str,
} from "./client.js";
import { DynamoStoreError, DynamoTransactionCanceledError } from "./errors.js";

/**
 * The single-table layout (ARCHITECTURE.md, "Jobs, queueing and concurrency"). Keys are readable,
 * because IAM matches them literally (`dynamodb:LeadingKeys` with `JOB#${aws:PrincipalTag/seifert:job}`);
 * every component is checked by `checkTransaction` or here, and none contains `#`.
 *
 * | Item | PK | SK |
 * |---|---|---|
 * | Job | `JOB#<id>` | `JOB` |
 * | Runner records | `RUN#<jobId>` | `P#<at>#<seq>`, `W#<at>#<seq>`, `A#<name>`, `REPORT#<phase>`, `START#<phase>`, `STOP#<phase>` |
 * | Queue entry | `STACK#<name>` | `Q#<position>#<jobId>` |
 * | Lease | `STACK#<name>` | `LEASE` |
 * | Stack state | `STACK#<name>` | `STATE` |
 * | Valid-plan index | `STACK#<name>` | `PLAN#<planId>` |
 * | Plan | `PLAN#<id>` | `PLAN` |
 * | Decision index | `PLAN#<planId>` | `D#<at>#<decisionId>` |
 * | Decision | `APPROVAL#<decisionId>` | `APPROVAL` |
 * | Credential | `CRED#<planId>#<slot>` | `CRED` (TTL attribute `ttlEpoch`, epoch seconds) |
 * | Audit event | `AUDIT#<stack>` | `<at>#<id>` |
 * | Drop code | `DROP#<sha256 of the code>` | `DROP` (TTL attribute `ttlEpoch`) |
 *
 * No secondary index: every access pattern is a key read or a consistent query of one partition.
 * The dashboard's views (S10) read per stack: the registry lists the stacks, and each stack's
 * queue, valid plans and audit are partitions of their own, so none needed an index.
 */
export const KEY = {
  job: (id: string) => ({ PK: s(`JOB#${id}`), SK: s("JOB") }),
  run: (jobId: string) => `RUN#${jobId}`,
  stack: (stack: string) => `STACK#${stack}`,
  queue: (stack: string, key: string) => ({
    PK: s(`STACK#${stack}`),
    SK: s(`Q#${key}`),
  }),
  lease: (stack: string) => ({ PK: s(`STACK#${stack}`), SK: s("LEASE") }),
  state: (stack: string) => ({ PK: s(`STACK#${stack}`), SK: s("STATE") }),
  planIndex: (stack: string, id: string) => ({
    PK: s(`STACK#${stack}`),
    SK: s(`PLAN#${id}`),
  }),
  plan: (id: string) => ({ PK: s(`PLAN#${id}`), SK: s("PLAN") }),
  decisionIndex: (planId: string, at: number, id: string) => ({
    PK: s(`PLAN#${planId}`),
    SK: s(`D#${auditKey(at, id)}`),
  }),
  decision: (id: string) => ({ PK: s(`APPROVAL#${id}`), SK: s("APPROVAL") }),
  credential: (planId: string, slot: string) => ({
    PK: s(`CRED#${planId}#${slot}`),
    SK: s("CRED"),
  }),
  dropCode: (id: string) => ({ PK: s(`DROP#${id}`), SK: s("DROP") }),
  audit: (stack: string, at: number, id: string) => ({
    PK: s(`AUDIT#${stack}`),
    SK: s(auditKey(at, id)),
  }),
} as const;

/** The TTL attribute the table's `ttl` block names (epoch seconds; `TTL` is a reserved word). */
export const TTL_ATTRIBUTE = "ttlEpoch";

type Write =
  | { Put: Record<string, unknown> }
  | { Update: Record<string, unknown> }
  | { Delete: Record<string, unknown> }
  | { ConditionCheck: Record<string, unknown> };

const NOT_EXISTS = "attribute_not_exists(PK)";
function data(value: unknown, key: Item, extra: Item = {}): Item {
  const item = { ...key, ...extra, data: s(JSON.stringify(value)) };
  assertItemSize(item);
  return item;
}

export interface DynamoStoreOptions {
  client: DynamoClient;
  clock?: Clock;
}

/** The `Store` over one DynamoDB table, with `TransactWriteItems` for every write set. */
export class DynamoStore implements Store {
  private readonly client: DynamoClient;
  private readonly clock: Clock;
  private readonly table: string;
  private seq = 0;

  constructor(options: DynamoStoreOptions) {
    this.client = options.client;
    this.clock = options.clock ?? systemClock;
    this.table = options.client.table;
  }

  private put(
    item: Item,
    condition?: string,
    values?: Item,
    names?: Record<string, string>,
  ): Write {
    return {
      Put: {
        TableName: this.table,
        Item: item,
        ...(condition ? { ConditionExpression: condition } : {}),
        ...(values && Object.keys(values).length
          ? { ExpressionAttributeValues: values }
          : {}),
        ...(names ? { ExpressionAttributeNames: names } : {}),
      },
    };
  }

  /** The writes of one operation; most map to one item, plans and decisions to two. */
  private writes(op: StoreOp): Write[] {
    const t = this.table;
    switch (op.op) {
      case "putJob":
        return [
          this.put(
            data(op.job, KEY.job(op.job.id), {
              status: s(op.job.status),
              version: n(op.job.version),
            }),
            NOT_EXISTS,
          ),
        ];
      case "updateJob":
        return [
          this.put(
            data(op.job, KEY.job(op.job.id), {
              status: s(op.job.status),
              version: n(op.job.version),
            }),
            "#status = :status AND #version = :version",
            {
              ":status": s(op.expected.status),
              ":version": n(op.expected.version),
            },
            { "#status": "status", "#version": "version" },
          ),
        ];
      case "enqueue":
        return [
          this.put(
            data(op.entry, KEY.queue(op.entry.stack, op.entry.key)),
            NOT_EXISTS,
          ),
        ];
      case "dequeue":
        return [
          {
            Delete: {
              TableName: t,
              Key: KEY.queue(op.stack, op.key),
              ConditionExpression: "attribute_exists(PK)",
            },
          },
        ];
      case "takeLease": {
        const item: Item = {
          ...KEY.lease(op.stack),
          fencingToken: n(op.fencingToken),
          jobId: s(op.jobId),
          acquiredAt: n(op.acquiredAt),
          expiresAt: n(op.expiresAt),
        };
        // The single conditional write: no lease yet, or the expected token with no live holder.
        return op.expectedToken === null
          ? [this.put(item, NOT_EXISTS)]
          : [
              this.put(
                item,
                "fencingToken = :token AND (attribute_not_exists(jobId) OR expiresAt < :now)",
                { ":token": n(op.expectedToken), ":now": n(op.now) },
              ),
            ];
      }
      case "releaseLease":
      case "reapLease":
      case "checkLease": {
        const values: Item = { ":token": n(op.fencingToken) };
        let condition: string;
        if (op.op === "reapLease") {
          condition =
            "fencingToken = :token AND attribute_exists(jobId) AND expiresAt < :now";
          values[":now"] = n(op.now);
        } else {
          condition = "jobId = :job AND fencingToken = :token";
          values[":job"] = s(op.jobId);
          if (op.unexpiredAt !== undefined) {
            condition += " AND expiresAt > :unexpired";
            values[":unexpired"] = n(op.unexpiredAt);
          }
        }
        const target = {
          TableName: t,
          Key: KEY.lease(op.stack),
          ConditionExpression: condition,
          ExpressionAttributeValues: values,
        };
        return op.op === "checkLease"
          ? [{ ConditionCheck: target }]
          : [
              {
                Update: {
                  ...target,
                  UpdateExpression: "REMOVE jobId, acquiredAt, expiresAt",
                },
              },
            ];
      }
      case "putState":
      case "checkState": {
        const expected = op.op === "putState" ? op.expectedVersion : op.version;
        const condition = expected === 0 ? NOT_EXISTS : "#version = :version";
        const values: Item | undefined =
          expected === 0 ? undefined : { ":version": n(expected) };
        const names = expected === 0 ? undefined : { "#version": "version" };
        if (op.op === "checkState")
          return [
            {
              ConditionCheck: {
                TableName: t,
                Key: KEY.state(op.stack),
                ConditionExpression: condition,
                ...(values
                  ? {
                      ExpressionAttributeValues: values,
                      ExpressionAttributeNames: names,
                    }
                  : {}),
              },
            },
          ];
        return [
          this.put(
            data(op.state, KEY.state(op.state.stack), {
              version: n(op.state.version),
            }),
            condition,
            values,
            names,
          ),
        ];
      }
      case "putPlan":
      case "updatePlan": {
        const plan = op.plan;
        const record = data(plan, KEY.plan(plan.id), {
          version: n(plan.version),
          state: s(plan.state),
        });
        const main =
          op.op === "putPlan"
            ? this.put(record, NOT_EXISTS)
            : this.put(
                record,
                "#version = :version",
                { ":version": n(op.expectedVersion) },
                { "#version": "version" },
              );
        const index: Write =
          plan.state === "valid"
            ? this.put({
                ...KEY.planIndex(plan.stack, plan.id),
                planId: s(plan.id),
              })
            : {
                Delete: {
                  TableName: t,
                  Key: KEY.planIndex(plan.stack, plan.id),
                },
              };
        return [main, index];
      }
      case "checkPlan":
        return [
          {
            ConditionCheck: {
              TableName: t,
              Key: KEY.plan(op.planId),
              ConditionExpression: "#version = :version",
              ExpressionAttributeNames: { "#version": "version" },
              ExpressionAttributeValues: { ":version": n(op.version) },
            },
          },
        ];
      case "putDecision": {
        const d = op.decision;
        return [
          this.put(data(d, KEY.decision(d.id)), NOT_EXISTS),
          this.put(
            data(d, KEY.decisionIndex(d.planId, d.at, d.id)),
            NOT_EXISTS,
          ),
        ];
      }
      case "putCredential": {
        const c = op.credential;
        return [
          this.put(
            data(c, KEY.credential(c.planId, c.slot), {
              expiresAt: n(c.expiresAt),
              [TTL_ATTRIBUTE]: n(Math.ceil(c.expiresAt / 1000)),
            }),
          ),
        ];
      }
      case "deleteCredential":
        return [
          { Delete: { TableName: t, Key: KEY.credential(op.planId, op.slot) } },
        ];
      case "putDropCode": {
        const code = op.code;
        return [
          this.put(
            data(code, KEY.dropCode(code.id), {
              expiresAt: n(code.expiresAt),
              [TTL_ATTRIBUTE]: n(Math.ceil(code.expiresAt / 1000)),
            }),
            NOT_EXISTS,
          ),
        ];
      }
      case "takeDropCode":
        return [
          {
            Delete: {
              TableName: t,
              Key: KEY.dropCode(op.id),
              ConditionExpression: "attribute_exists(PK) AND expiresAt > :now",
              ExpressionAttributeValues: { ":now": n(op.now) },
            },
          },
        ];
      case "putAudit":
        return [
          this.put(
            data(op.event, KEY.audit(op.event.stack, op.event.at, op.event.id)),
            NOT_EXISTS,
          ),
        ];
    }
  }

  async transact(ops: readonly StoreOp[]): Promise<TransactResult> {
    checkTransaction(ops);
    const items: Write[] = [];
    const owner: number[] = [];
    for (const [index, op] of ops.entries())
      for (const write of this.writes(op)) {
        items.push(write);
        owner.push(index);
      }
    try {
      await this.client.request("TransactWriteItems", {
        TransactItems: items,
        ClientRequestToken: crypto.randomUUID(),
      });
      return { ok: true };
    } catch (error) {
      if (!(error instanceof DynamoTransactionCanceledError)) throw error;
      const codes = error.reasons.map((reason) => reason.code ?? "None");
      const failed = codes.indexOf("ConditionalCheckFailed");
      if (failed !== -1) return { ok: false, failed: owner[failed] ?? -1 };
      // Another transaction touched one of the items at the same moment: a conflict to retry.
      if (codes.includes("TransactionConflict"))
        return { ok: false, failed: -1 };
      throw new DynamoStoreError(
        `DynamoDB transaction canceled: ${[...new Set(codes)].join(", ")}`,
        "TransactionCanceledException",
      );
    }
  }

  private async getItem(key: Item): Promise<Item | undefined> {
    const result = await this.client.request("GetItem", {
      TableName: this.table,
      Key: key,
      ConsistentRead: true,
    });
    return result.Item as Item | undefined;
  }
  private async record<T>(key: Item): Promise<T | null> {
    const item = await this.getItem(key);
    const text = str(item, "data");
    if (item && text === undefined)
      throw new DynamoStoreError("Invalid DynamoDB store item");
    return text === undefined ? null : (JSON.parse(text) as T);
  }
  /** A consistent query of one partition, paged until `limit` items or the end. */
  private async query(
    pk: string,
    sort: { prefix?: string; after?: string },
    limit = Number.POSITIVE_INFINITY,
  ): Promise<{ items: Item[]; more: boolean }> {
    const items: Item[] = [];
    let start: Item | undefined;
    const values: Item = { ":pk": s(pk) };
    let condition = "PK = :pk";
    if (sort.prefix !== undefined) {
      condition += " AND begins_with(SK, :prefix)";
      values[":prefix"] = s(sort.prefix);
    } else if (sort.after !== undefined) {
      condition += " AND SK > :after";
      values[":after"] = s(sort.after);
    }
    do {
      const result = await this.client.request("Query", {
        TableName: this.table,
        KeyConditionExpression: condition,
        ExpressionAttributeValues: values,
        ConsistentRead: true,
        ...(Number.isFinite(limit)
          ? { Limit: Math.min(1000, limit - items.length) }
          : {}),
        ...(start ? { ExclusiveStartKey: start } : {}),
      });
      items.push(...((result.Items as Item[] | undefined) ?? []));
      start = result.LastEvaluatedKey as Item | undefined;
    } while (start && items.length < limit);
    return { items, more: start !== undefined };
  }
  private parseData<T>(item: Item): T {
    const text = str(item, "data");
    if (text === undefined)
      throw new DynamoStoreError("Invalid DynamoDB store item");
    return JSON.parse(text) as T;
  }

  getJob(id: string) {
    return this.record<JobRecord>(KEY.job(id));
  }
  async getLease(stack: string): Promise<LeaseRecord | null> {
    const item = await this.getItem(KEY.lease(stack));
    if (!item) return null;
    const jobId = str(item, "jobId");
    return {
      stack,
      fencingToken: num(item, "fencingToken") as number,
      ...(jobId === undefined
        ? {}
        : {
            holder: {
              jobId,
              acquiredAt: num(item, "acquiredAt") as number,
              expiresAt: num(item, "expiresAt") as number,
            },
          }),
    };
  }
  getStackState(stack: string) {
    return this.record<StackState>(KEY.state(stack));
  }
  async listQueue(stack: string, limit?: number) {
    const { items } = await this.query(
      KEY.stack(stack),
      { prefix: "Q#" },
      limit,
    );
    return items.map((item) => this.parseData<QueueEntry>(item));
  }
  getPlan(id: string) {
    return this.record<PlanRecord>(KEY.plan(id));
  }
  async listValidPlans(stack: string) {
    const { items } = await this.query(KEY.stack(stack), { prefix: "PLAN#" });
    return items.map((item) => str(item, "planId") as string).sort();
  }
  getDecision(id: string) {
    return this.record<DecisionRecord>(KEY.decision(id));
  }
  async listDecisions(planId: string) {
    const { items } = await this.query(`PLAN#${planId}`, { prefix: "D#" });
    return items.map((item) => this.parseData<DecisionRecord>(item));
  }
  async getDropCode(id: string, now: number) {
    const record = await this.record<DropCodeRecord>(KEY.dropCode(id));
    return record && record.expiresAt > now ? record : null;
  }
  async getCredential(planId: string, slot: string, now: number) {
    // The TTL deletes expired records eventually (within days); reads never return them.
    const record = await this.record<CredentialRecord>(
      KEY.credential(planId, slot),
    );
    return record && record.expiresAt > now ? record : null;
  }
  async listAudit(
    stack: string,
    options: { after?: string; limit?: number } = {},
  ) {
    if (options.after !== undefined && !AUDIT_CURSOR.test(options.after))
      throw new StoreUsageError("invalid audit cursor");
    const limit = options.limit ?? 100;
    const { items } = await this.query(
      `AUDIT#${stack}`,
      options.after === undefined ? {} : { after: options.after },
      limit + 1,
    );
    const page = items.slice(0, limit);
    const events = page.map((item) => this.parseData<AuditEvent>(item));
    return items.length > limit
      ? { events, next: str(page[page.length - 1], "SK") as string }
      : { events };
  }

  /**
   * The runner's writes. Each is a plain conditional `PutItem` under `RUN#<jobId>`, the only
   * partition the runner's session may write (`job-write`). A retried write that already landed
   * fails its condition and is accepted when the stored record is the same.
   */
  runnerJournal(jobId: string): RunnerJournal {
    checkRunnerJobId(jobId);
    const pk = `RUN#${jobId}`;
    const putOnce = async (sk: string, value: unknown, what: string) => {
      try {
        await this.client.request("PutItem", {
          TableName: this.table,
          Item: data(value, { PK: s(pk), SK: s(sk) }),
          ConditionExpression: NOT_EXISTS,
        });
      } catch (error) {
        if (
          !(error instanceof DynamoStoreError) ||
          error.providerCode !== "ConditionalCheckFailedException"
        )
          throw error;
        const existing = await this.record<unknown>({ PK: s(pk), SK: s(sk) });
        if (!sameJson(existing, value))
          throw new RunnerJournalConflictError(
            `${what} is already recorded differently`,
          );
      }
    };
    const entry = (prefix: string) => {
      this.seq += 1;
      const random = crypto.getRandomValues(new Uint32Array(1))[0] as number;
      return `${prefix}#${auditKey(this.clock.now(), `${String(this.seq).padStart(9, "0")}-${random.toString(16)}`)}`;
    };
    return {
      jobId,
      progress: (event) => {
        const record: RunnerProgressRecord = {
          at: this.clock.now(),
          step: event.step,
          message: event.message,
        };
        return putOnce(entry("P"), record, "progress");
      },
      warning: (warning: JsonValue) =>
        putOnce(entry("W"), warning, "a warning"),
      artifact: async (pointer: ArtifactPointerRecord) => {
        checkArtifactPointer(pointer);
        await putOnce(`A#${pointer.name}`, pointer, `artifact ${pointer.name}`);
      },
      report: (report: RunnerReportRecord) =>
        putOnce(
          `REPORT#${report.phase === "apply" ? "apply" : "plan"}`,
          report,
          `the job's ${report.phase} report`,
        ),
      started: async (start: RunnerStartRecord) => {
        checkRunnerStart(start);
        await putOnce(
          `START#${start.phase}`,
          start,
          `the job's ${start.phase} phase claim`,
        );
      },
    };
  }

  /** A stop request: `RUN#<jobId>` / `STOP#<phase>`, the first one kept. */
  async requestRunnerStop(
    jobId: string,
    request: RunnerStopRequest,
  ): Promise<void> {
    checkRunnerJobId(jobId);
    checkRunnerStop(request);
    try {
      await this.client.request("PutItem", {
        TableName: this.table,
        Item: data(request, {
          PK: s(`RUN#${jobId}`),
          SK: s(`STOP#${request.phase}`),
        }),
        ConditionExpression: NOT_EXISTS,
      });
    } catch (error) {
      if (
        !(error instanceof DynamoStoreError) ||
        error.providerCode !== "ConditionalCheckFailedException"
      )
        throw error;
    }
  }

  async readRunnerRecords(jobId: string): Promise<RunnerRecords> {
    checkRunnerJobId(jobId);
    const { items } = await this.query(`RUN#${jobId}`, {});
    const records: RunnerRecords = {
      progress: [],
      warnings: [],
      artifacts: [],
      reports: {},
    };
    for (const item of items) {
      const sk = str(item, "SK") as string;
      if (sk.startsWith("P#")) records.progress.push(this.parseData(item));
      else if (sk.startsWith("W#")) records.warnings.push(this.parseData(item));
      else if (sk.startsWith("A#"))
        records.artifacts.push(this.parseData(item));
      else if (sk === "REPORT#plan")
        records.reports.plan = this.parseData(item);
      else if (sk === "REPORT#apply")
        records.reports.apply = this.parseData(item);
      else if (sk === "START#plan" || sk === "START#apply") {
        records.starts ??= {};
        records.starts[sk === "START#plan" ? "plan" : "apply"] =
          this.parseData(item);
      } else if (sk === "STOP#plan" || sk === "STOP#apply") {
        records.stops ??= {};
        records.stops[sk === "STOP#plan" ? "plan" : "apply"] =
          this.parseData(item);
      }
    }
    return records;
  }
}
