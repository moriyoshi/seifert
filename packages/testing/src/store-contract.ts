import {
  type AuditEvent,
  type Clock,
  type CredentialRecord,
  type DecisionRecord,
  type DropCodeRecord,
  type IdGenerator,
  type JobRecord,
  newJob,
  type PlanRecord,
  type PrincipalSnapshot,
  queueKey,
  RunnerJournalConflictError,
  Scheduler,
  type SchedulerStack,
  type Store,
  type StoreOp,
  StoreUsageError,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";

export interface StoreHarness {
  store: Store;
  dispose?: () => Promise<void> | void;
}

export interface StoreContractOptions {
  /** Per-test timeout for the slower scheduler and concurrency cases (ms). */
  timeoutMs?: number;
  /** Size of the concurrency scenario. */
  concurrency?: ConcurrencyOptions;
}

/** A clock tests move by hand. */
export class VirtualClock implements Clock {
  constructor(private t = 1_000_000) {}
  now(): number {
    return this.t;
  }
  advance(ms: number): number {
    this.t += ms;
    return this.t;
  }
}

/** Distinct, readable IDs (`<prefix>-<n>`), unique per generator. */
export class SequentialIds implements IdGenerator {
  private n = 0;
  constructor(private readonly prefix: string) {}
  next(): string {
    this.n += 1;
    return `${this.prefix}-${this.n}`;
  }
}

/** A small seeded PRNG (mulberry32), so a failing scenario can be named by its seed. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const ALICE: PrincipalSnapshot = {
  kind: "oidc",
  issuer: "https://issuer.example",
  subject: "alice",
  canonicalId: "email:alice@example.com",
  actor: "human",
};

export function testStack(
  name: string,
  plans: SchedulerStack["plans"] = "serialize",
  overrides: Partial<SchedulerStack> = {},
): SchedulerStack {
  return {
    name,
    plans,
    maxTimeoutMs: 3_600_000,
    queueTimeoutMs: 600_000,
    variables: {
      image_tag: { type: "string", pattern: "v\\d+\\.\\d+\\.\\d+" },
      replicas: { type: "number", minimum: 1, maximum: 9 },
    },
    ...overrides,
  };
}

function jobRecord(
  id: string,
  stack: string,
  overrides: Partial<JobRecord> = {},
): JobRecord {
  return {
    ...newJob(id, "plan"),
    stack,
    submittedAt: 10,
    updatedAt: 10,
    queuedAt: 10,
    requester: ALICE,
    plans: "serialize",
    timeoutMs: 60_000,
    queueTimeoutMs: 60_000,
    ...overrides,
  };
}
function planRecord(
  id: string,
  stack: string,
  overrides: Partial<PlanRecord> = {},
): PlanRecord {
  return {
    id,
    stack,
    jobId: `${id}-job`,
    version: 1,
    state: "valid",
    generation: 0,
    createdAt: 10,
    sha256: "a".repeat(64),
    jsonSha256: "b".repeat(64),
    fingerprint: `hmac-sha256:${"c".repeat(64)}`,
    obligationFingerprints: { platform: `hmac-sha256:${"d".repeat(64)}` },
    ...overrides,
  };
}
const PLAN_RESULT = {
  sha256: "1".repeat(64),
  jsonSha256: "2".repeat(64),
  fingerprint: `hmac-sha256:${"3".repeat(64)}`,
  obligationFingerprints: {},
};

/**
 * The `Store` port contract: every operation's condition, atomicity, the read shapes, the
 * runner journal, the scheduler's behaviour over the store, and a concurrency scenario asserting
 * that leased phases (applies, serialized plans) never overlap on a stack.
 */
export function storeContract(
  name: string,
  create: () => Promise<StoreHarness>,
  options: StoreContractOptions = {},
): void {
  const timeout = options.timeoutMs ?? 30_000;
  let counter = 0;
  const tag = Math.floor(Math.random() * 1e9).toString(36);
  const fresh = (prefix: string) => `${prefix}-${tag}-${++counter}`;
  async function using<T>(body: (store: Store) => Promise<T>): Promise<T> {
    const harness = await create();
    try {
      return await body(harness.store);
    } finally {
      await harness.dispose?.();
    }
  }
  const ok = async (store: Store, ops: StoreOp[]) =>
    expect(await store.transact(ops)).toEqual({ ok: true });
  const fails = async (store: Store, ops: StoreOp[]) =>
    expect((await store.transact(ops)).ok).toBe(false);

  describe(`Store contract: ${name}`, () => {
    describe("operations", () => {
      it("creates a job once and compares-and-sets its updates", () =>
        using(async (store) => {
          const id = fresh("job");
          const job = jobRecord(id, "net", {
            variables: { a: [1, { b: null }] },
          });
          expect(await store.getJob(id)).toBeNull();
          await ok(store, [{ op: "putJob", job }]);
          expect(await store.getJob(id)).toEqual(job);
          await fails(store, [{ op: "putJob", job }]);
          const next = { ...job, status: "WAITING_LEASE" as const, version: 1 };
          await fails(store, [
            {
              op: "updateJob",
              job: next,
              expected: { status: "QUEUED", version: 1 },
            },
          ]);
          await fails(store, [
            {
              op: "updateJob",
              job: next,
              expected: { status: "RUNNING", version: 0 },
            },
          ]);
          await ok(store, [
            {
              op: "updateJob",
              job: next,
              expected: { status: "QUEUED", version: 0 },
            },
          ]);
          expect(await store.getJob(id)).toEqual(next);
          await fails(store, [
            {
              op: "updateJob",
              job: jobRecord(fresh("missing"), "net"),
              expected: { status: "QUEUED", version: 0 },
            },
          ]);
        }));

      it("returns copies that callers cannot change", () =>
        using(async (store) => {
          const id = fresh("job");
          await ok(store, [{ op: "putJob", job: jobRecord(id, "net") }]);
          const read = (await store.getJob(id)) as JobRecord;
          read.status = "FAILED";
          expect((await store.getJob(id))?.status).toBe("QUEUED");
        }));

      it("keeps each stack's queue in FIFO order", () =>
        using(async (store) => {
          const [a, b, c] = [fresh("a"), fresh("b"), fresh("c")];
          const entry = (stack: string, position: number, jobId: string) => ({
            op: "enqueue" as const,
            entry: {
              stack,
              key: queueKey(position, jobId),
              jobId,
              kind: "plan" as const,
              phase: "plan" as const,
              sha: "abc",
              enqueuedAt: position,
            },
          });
          await ok(store, [entry("net", 300, c)]);
          await ok(store, [entry("net", 100, a), entry("dns", 50, b)]);
          await ok(store, [entry("net", 200, b)]);
          await fails(store, [entry("net", 200, b)]);
          expect((await store.listQueue("net")).map((e) => e.jobId)).toEqual([
            a,
            b,
            c,
          ]);
          expect((await store.listQueue("net", 1)).map((e) => e.jobId)).toEqual(
            [a],
          );
          expect(await store.listQueue("dns")).toEqual([
            entry("dns", 50, b).entry,
          ]);
          await ok(store, [
            { op: "dequeue", stack: "net", key: queueKey(100, a) },
          ]);
          await fails(store, [
            { op: "dequeue", stack: "net", key: queueKey(100, a) },
          ]);
          expect((await store.listQueue("net")).map((e) => e.jobId)).toEqual([
            b,
            c,
          ]);
          expect(await store.listQueue("other")).toEqual([]);
        }));

      it("takes the lease with one conditional write and a monotonic token", () =>
        using(async (store) => {
          const take = (
            expectedToken: number | null,
            jobId: string,
            now: number,
            expiresAt: number,
          ): StoreOp => ({
            op: "takeLease",
            stack: "net",
            expectedToken,
            now,
            jobId,
            fencingToken: (expectedToken ?? 0) + 1,
            acquiredAt: now,
            expiresAt,
          });
          expect(await store.getLease("net")).toBeNull();
          await ok(store, [take(null, "a", 100, 200)]);
          expect(await store.getLease("net")).toEqual({
            stack: "net",
            fencingToken: 1,
            holder: { jobId: "a", acquiredAt: 100, expiresAt: 200 },
          });
          await fails(store, [take(null, "b", 150, 300)]);
          await fails(store, [take(1, "b", 150, 300)]); // held
          await fails(store, [take(1, "b", 200, 300)]); // expiresAt < now is strict
          await fails(store, [take(0, "b", 201, 300)]); // wrong token
          await ok(store, [take(1, "b", 201, 300)]); // expired: taken over
          expect((await store.getLease("net"))?.fencingToken).toBe(2);
          await fails(store, [
            {
              op: "checkLease",
              stack: "net",
              jobId: "a",
              fencingToken: 1,
              unexpiredAt: 210,
            },
          ]);
          await ok(store, [
            {
              op: "checkLease",
              stack: "net",
              jobId: "b",
              fencingToken: 2,
              unexpiredAt: 299,
            },
          ]);
          await fails(store, [
            {
              op: "checkLease",
              stack: "net",
              jobId: "b",
              fencingToken: 2,
              unexpiredAt: 300,
            },
          ]);
          await fails(store, [
            { op: "releaseLease", stack: "net", jobId: "a", fencingToken: 1 },
          ]);
          await fails(store, [
            {
              op: "releaseLease",
              stack: "net",
              jobId: "b",
              fencingToken: 2,
              unexpiredAt: 300,
            },
          ]);
          await ok(store, [
            {
              op: "releaseLease",
              stack: "net",
              jobId: "b",
              fencingToken: 2,
              unexpiredAt: 250,
            },
          ]);
          expect(await store.getLease("net")).toEqual({
            stack: "net",
            fencingToken: 2,
          });
          await fails(store, [
            { op: "releaseLease", stack: "net", jobId: "b", fencingToken: 2 },
          ]);
          await fails(store, [take(null, "c", 260, 400)]);
          await ok(store, [take(2, "c", 260, 400)]); // released: free at once
          await fails(store, [
            { op: "reapLease", stack: "net", fencingToken: 3, now: 400 },
          ]);
          await fails(store, [
            { op: "reapLease", stack: "net", fencingToken: 2, now: 401 },
          ]);
          await ok(store, [
            { op: "reapLease", stack: "net", fencingToken: 3, now: 401 },
          ]);
          expect(await store.getLease("net")).toEqual({
            stack: "net",
            fencingToken: 3,
          });
          expect(await store.getLease("dns")).toBeNull();
          await expect(
            store.transact([
              take(3, "d", 500, 600),
              { ...take(3, "d", 500, 600) },
            ]),
          ).rejects.toThrow(StoreUsageError);
          await expect(
            store.transact([
              {
                ...(take(3, "d", 500, 600) as Extract<
                  StoreOp,
                  { op: "takeLease" }
                >),
                fencingToken: 9,
              },
            ]),
          ).rejects.toThrow(StoreUsageError);
        }));

      it("compares-and-sets stack state by version", () =>
        using(async (store) => {
          const state = { stack: "net", version: 1, generation: 0 };
          expect(await store.getStackState("net")).toBeNull();
          await ok(store, [{ op: "checkState", stack: "net", version: 0 }]);
          await fails(store, [{ op: "checkState", stack: "net", version: 1 }]);
          await ok(store, [{ op: "putState", state, expectedVersion: 0 }]);
          await fails(store, [{ op: "putState", state, expectedVersion: 0 }]);
          const attention = {
            id: "att-1",
            since: 5,
            reason: "lock-may-be-held" as const,
            jobId: "j",
            lockId: "6a9b",
          };
          const next = {
            ...state,
            version: 2,
            generation: 1,
            lastAppliedSha: "f00",
            attention,
          };
          await ok(store, [
            { op: "putState", state: next, expectedVersion: 1 },
          ]);
          expect(await store.getStackState("net")).toEqual(next);
          const { attention: _, ...cleared } = { ...next, version: 3 };
          await ok(store, [
            { op: "putState", state: cleared, expectedVersion: 2 },
          ]);
          expect(await store.getStackState("net")).toEqual(cleared);
          await ok(store, [{ op: "checkState", stack: "net", version: 3 }]);
        }));

      it("indexes valid plans per stack and versions their updates", () =>
        using(async (store) => {
          const [p, q] = [fresh("plan"), fresh("plan")];
          const plan = planRecord(p, "net", { summary: { changes: 3 } });
          await ok(store, [
            { op: "putPlan", plan },
            { op: "putPlan", plan: planRecord(q, "net") },
          ]);
          await fails(store, [{ op: "putPlan", plan }]);
          expect(await store.getPlan(p)).toEqual(plan);
          expect((await store.listValidPlans("net")).sort()).toEqual(
            [p, q].sort(),
          );
          expect(await store.listValidPlans("dns")).toEqual([]);
          await ok(store, [{ op: "checkPlan", planId: p, version: 1 }]);
          await fails(store, [{ op: "checkPlan", planId: p, version: 2 }]);
          await fails(store, [
            { op: "checkPlan", planId: fresh("none"), version: 1 },
          ]);
          const stale = {
            ...plan,
            version: 2,
            state: "stale" as const,
            closedAt: 20,
          };
          await fails(store, [
            {
              op: "updatePlan",
              plan: { ...stale, version: 3 },
              expectedVersion: 2,
            },
          ]);
          await ok(store, [
            { op: "updatePlan", plan: stale, expectedVersion: 1 },
          ]);
          expect(await store.getPlan(p)).toEqual(stale);
          expect(await store.listValidPlans("net")).toEqual([q]);
        }));

      it("appends approval decisions and lists them per plan", () =>
        using(async (store) => {
          const planId = fresh("plan");
          const decision = (id: string, at: number): DecisionRecord => ({
            id,
            planId,
            stack: "net",
            at,
            decision: "approve",
            obligationIds: ["platform"],
            principal: ALICE,
            planSha256: "a".repeat(64),
            fingerprints: { platform: "hmac-sha256:00" },
          });
          const [d1, d2, d3] = [fresh("d"), fresh("d"), fresh("d")];
          await ok(store, [{ op: "putDecision", decision: decision(d2, 20) }]);
          await ok(store, [{ op: "putDecision", decision: decision(d1, 10) }]);
          await ok(store, [
            {
              op: "putDecision",
              decision: { ...decision(d3, 30), decision: "withdraw" },
            },
          ]);
          await fails(store, [
            {
              op: "putDecision",
              decision: { ...decision(d1, 10), decision: "reject" },
            },
          ]);
          expect((await store.getDecision(d1))?.decision).toBe("approve");
          expect((await store.listDecisions(planId)).map((d) => d.id)).toEqual([
            d1,
            d2,
            d3,
          ]);
          expect(await store.listDecisions(fresh("other"))).toEqual([]);
        }));

      it("keeps credential records until they expire or are deleted", () =>
        using(async (store) => {
          // Real epoch times: a backend's own TTL (DynamoDB's, the SQLite purge) runs on real time.
          const base = Date.now() + 3_600_000;
          const planId = fresh("plan");
          const credential: CredentialRecord = {
            planId,
            slot: "prod",
            planJobId: "job-1",
            ciphertext: "AQID",
            mode: "assume",
            accountId: "111111111111",
            principal: ALICE,
            callerArn: "arn:aws:sts::111111111111:assumed-role/admin/alice",
            suppliedAt: base - 60_000,
            expiresAt: base,
          };
          await ok(store, [{ op: "putCredential", credential }]);
          expect(await store.getCredential(planId, "prod", base - 1)).toEqual(
            credential,
          );
          expect(await store.getCredential(planId, "prod", base)).toBeNull();
          expect(await store.getCredential(planId, "other", 0)).toBeNull();
          const renewed = {
            ...credential,
            ciphertext: "BAUG",
            expiresAt: base + 4_000,
          };
          await ok(store, [{ op: "putCredential", credential: renewed }]);
          expect(
            await store.getCredential(planId, "prod", base + 1_000),
          ).toEqual(renewed);
          await ok(store, [{ op: "deleteCredential", planId, slot: "prod" }]);
          await ok(store, [{ op: "deleteCredential", planId, slot: "prod" }]);
          expect(await store.getCredential(planId, "prod", 0)).toBeNull();
        }));

      it("keeps drop codes once and takes each at most once before it expires", () =>
        using(async (store) => {
          const base = Date.now() + 3_600_000;
          const id = (counter++).toString(16).padStart(64, "d");
          const code: DropCodeRecord = {
            id,
            planId: fresh("plan"),
            slot: "prod",
            planJobId: "job-1",
            stack: "network",
            principal: ALICE,
            issuedAt: base - 60_000,
            expiresAt: base,
          };
          await ok(store, [{ op: "putDropCode", code }]);
          expect((await store.transact([{ op: "putDropCode", code }])).ok).toBe(
            false,
          );
          expect(await store.getDropCode(id, base - 1)).toEqual(code);
          expect(await store.getDropCode(id, base)).toBeNull();
          // Expired: it cannot be taken.
          expect(
            await store.transact([{ op: "takeDropCode", id, now: base }]),
          ).toEqual({ ok: false, failed: 0 });
          await ok(store, [{ op: "takeDropCode", id, now: base - 1 }]);
          expect(await store.getDropCode(id, 0)).toBeNull();
          // Single use: a second take fails.
          expect(
            (await store.transact([{ op: "takeDropCode", id, now: base - 1 }]))
              .ok,
          ).toBe(false);
        }));

      it("appends audit events and pages them in order", () =>
        using(async (store) => {
          const stack = `audit-${counter++}`;
          const event = (at: number, id: string): AuditEvent => ({
            stack,
            at,
            id,
            type: "job.submitted",
            principal: ALICE,
            jobId: "j",
            data: { kind: "plan" },
          });
          const ids = Array.from({ length: 5 }, () => fresh("e"));
          for (const [i, id] of ids.entries())
            await ok(store, [{ op: "putAudit", event: event(100 - i, id) }]);
          await fails(store, [
            {
              op: "putAudit",
              event: { ...event(100, ids[0] as string), type: "x" },
            },
          ]);
          const first = await store.listAudit(stack, { limit: 2 });
          expect(first.events.map((e) => e.id)).toEqual([ids[4], ids[3]]);
          expect(first.next).toBeTypeOf("string");
          const second = await store.listAudit(stack, {
            after: first.next,
            limit: 10,
          });
          expect(second.events.map((e) => e.id)).toEqual([
            ids[2],
            ids[1],
            ids[0],
          ]);
          expect(second.next).toBeUndefined();
          expect(second.events[2]).toEqual(event(100, ids[0] as string));
          await expect(
            store.listAudit(stack, { after: "bogus" }),
          ).rejects.toThrow(StoreUsageError);
        }));

      it("applies a transaction entirely or not at all", () =>
        using(async (store) => {
          const id = fresh("job");
          const job = jobRecord(id, "net", { queueKey: queueKey(5, id) });
          await ok(store, [
            {
              op: "putState",
              state: { stack: "net", version: 1, generation: 0 },
              expectedVersion: 0,
            },
          ]);
          await fails(store, [
            { op: "putJob", job },
            {
              op: "enqueue",
              entry: {
                stack: "net",
                key: queueKey(5, id),
                jobId: id,
                kind: "plan",
                phase: "plan",
                enqueuedAt: 5,
              },
            },
            {
              op: "takeLease",
              stack: "net",
              expectedToken: null,
              now: 5,
              jobId: id,
              fencingToken: 1,
              acquiredAt: 5,
              expiresAt: 50,
            },
            { op: "checkState", stack: "net", version: 0 },
          ]);
          expect(await store.getJob(id)).toBeNull();
          expect(await store.listQueue("net")).toEqual([]);
          expect(await store.getLease("net")).toBeNull();
          await expect(store.transact([])).rejects.toThrow(StoreUsageError);
          await expect(
            store.transact([
              { op: "checkState", stack: "net", version: 1 },
              { op: "checkState", stack: "net", version: 1 },
            ]),
          ).rejects.toThrow(StoreUsageError);
          await expect(
            store.transact([
              { op: "checkState", stack: "Bad#Name", version: 1 },
            ]),
          ).rejects.toThrow(StoreUsageError);
        }));

      it("records the runner's progress, warnings, artifacts and one report per phase for its job only", () =>
        using(async (store) => {
          const jobId = fresh("job");
          const journal = store.runnerJournal(jobId);
          expect(journal.jobId).toBe(jobId);
          await journal.progress({ step: "init", message: "terraform init" });
          await journal.progress({ step: "plan", message: "terraform plan" });
          await journal.warning({ kind: "source-scan", issues: [] });
          const pointer = {
            name: "plan.tfplan",
            sha256: "e".repeat(64),
            size: 12,
            location: `jobs/${jobId}/plan.tfplan`,
          };
          await journal.artifact(pointer);
          await journal.artifact({ ...pointer });
          await expect(
            journal.artifact({ ...pointer, size: 13 }),
          ).rejects.toThrow(RunnerJournalConflictError);
          await expect(
            journal.artifact({ ...pointer, name: "../x" }),
          ).rejects.toThrow(StoreUsageError);
          const report = {
            at: 50,
            phase: "plan" as const,
            status: "TIMED_OUT",
            lock: { mayBeHeld: true, id: "lock" },
            report: { issues: [] },
          };
          await journal.report(report);
          await journal.report({ ...report });
          await expect(
            journal.report({ ...report, status: "FAILED" }),
          ).rejects.toThrow(RunnerJournalConflictError);
          const applied = {
            ...report,
            phase: "apply" as const,
            status: "SUCCEEDED",
          };
          await journal.report(applied);
          const records = await store.readRunnerRecords(jobId);
          expect(records.progress.map((p) => p.step)).toEqual(["init", "plan"]);
          expect(records.warnings).toEqual([
            { kind: "source-scan", issues: [] },
          ]);
          expect(records.artifacts).toEqual([pointer]);
          expect(records.reports).toEqual({ plan: report, apply: applied });
          expect(await store.readRunnerRecords(fresh("other"))).toEqual({
            progress: [],
            warnings: [],
            artifacts: [],
            reports: {},
          });
          expect(() => store.runnerJournal("../x")).toThrow(StoreUsageError);
        }));

      it("keeps one claim per phase and the first stop request per phase", () =>
        using(async (store) => {
          const jobId = fresh("job");
          const journal = store.runnerJournal(jobId);
          const start = {
            phase: "plan" as const,
            at: 10,
            invocation: "8476a536-e9f4-11e8-9739-2dfe598c3fcd",
            deadlineAt: 900_010,
          };
          await journal.started(start);
          await journal.started({ ...start });
          await expect(
            journal.started({ ...start, invocation: "another-invocation" }),
          ).rejects.toThrow(RunnerJournalConflictError);
          await expect(
            journal.started({ ...start, invocation: "../x" }),
          ).rejects.toThrow(StoreUsageError);
          expect((await store.readRunnerRecords(jobId)).stops).toBeUndefined();
          const stop = { phase: "plan" as const, at: 20, reason: "cancelled" };
          await store.requestRunnerStop(jobId, stop);
          await store.requestRunnerStop(jobId, {
            ...stop,
            at: 30,
            reason: "again",
          });
          await expect(
            store.requestRunnerStop(jobId, {
              ...stop,
              reason: "x".repeat(257),
            }),
          ).rejects.toThrow(StoreUsageError);
          await expect(store.requestRunnerStop("../x", stop)).rejects.toThrow(
            StoreUsageError,
          );
          const records = await store.readRunnerRecords(jobId);
          expect(records.starts).toEqual({ plan: start });
          expect(records.stops).toEqual({ plan: stop });
          const other = await store.readRunnerRecords(fresh("other"));
          expect(other.starts).toBeUndefined();
          expect(other.stops).toBeUndefined();
        }));
    });

    describe("scheduler", () => {
      function setup(store: Store) {
        const clock = new VirtualClock();
        const ids = new SequentialIds(fresh("s"));
        const scheduler = new Scheduler({
          store,
          clock,
          ids,
          backstopMarginMs: 1_000,
        });
        return { clock, scheduler };
      }
      const submitted = async (
        scheduler: Scheduler,
        request: Parameters<Scheduler["submit"]>[0],
      ) => {
        const result = await scheduler.submit(request);
        if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
        return result.job;
      };
      const plan = (stack: SchedulerStack, sha = "sha-1") => ({
        stack,
        kind: "plan" as const,
        requester: ALICE,
        timeoutMs: 60_000,
        sha,
      });
      async function runPlan(scheduler: Scheduler, job: JobRecord, arm = true) {
        const acquired = await scheduler.acquire(job.id);
        expect(acquired.outcome).toBe("acquired");
        const token = (acquired as { job: JobRecord }).job
          .fencingToken as number;
        expect((await scheduler.start(job.id, token)).ok).toBe(true);
        const done = await scheduler.finish(
          job.id,
          token,
          { type: "plan.completed", fencingToken: token },
          { plan: PLAN_RESULT },
        );
        expect(done).toMatchObject({ ok: true, job: { status: "PLANNED" } });
        if (arm)
          for (const type of [
            "gate.opened",
            "approval.met",
            "credentials.met",
          ] as const)
            expect((await scheduler.advance(job.id, { type })).ok).toBe(true);
        return token;
      }
      async function runApply(scheduler: Scheduler, job: JobRecord) {
        const acquired = await scheduler.acquire(job.id);
        expect(acquired.outcome).toBe("acquired");
        const token = (acquired as { job: JobRecord }).job
          .fencingToken as number;
        expect((await scheduler.start(job.id, token)).ok).toBe(true);
        return scheduler.finish(job.id, token, {
          type: "apply.completed",
          fencingToken: token,
        });
      }

      it("validates submissions against the stack", { timeout }, () =>
        using(async (store) => {
          const { scheduler } = setup(store);
          const stack = testStack(fresh("v"));
          const refused = await scheduler.submit({
            ...plan(stack),
            variables: { nope: 1, image_tag: "latest", replicas: 12 },
          });
          expect(refused).toMatchObject({ ok: false, reason: "invalid" });
          expect(
            (refused as { issues: { path: string }[] }).issues
              .map((i) => i.path)
              .sort(),
          ).toEqual([
            "variables.image_tag",
            "variables.nope",
            "variables.replicas",
          ]);
          expect(
            await scheduler.submit({ ...plan(stack), timeoutMs: 3_600_001 }),
          ).toMatchObject({ ok: false, reason: "invalid" });
          expect(
            await scheduler.submit({ ...plan(stack), kind: "apply" }),
          ).toMatchObject({ ok: false, reason: "invalid" });
          expect(
            await scheduler.submit({
              ...plan(stack),
              kind: "apply",
              planId: "missing",
            }),
          ).toMatchObject({ ok: false, reason: "plan-not-current" });
          const job = await submitted(scheduler, {
            ...plan(stack),
            variables: { image_tag: "v1.2.3", replicas: 3 },
          });
          expect(job).toMatchObject({
            status: "QUEUED",
            version: 0,
            kind: "plan",
            stack: stack.name,
            variables: { image_tag: "v1.2.3", replicas: 3 },
          });
          expect((await store.getJob(job.id))?.queueKey).toBe(job.queueKey);
          const audit = await store.listAudit(stack.name);
          expect(audit.events.map((e) => e.type)).toEqual(["job.submitted"]);
        }),
      );

      it(
        "grants the lease to the queue head only, in FIFO order, with growing tokens",
        { timeout },
        () =>
          using(async (store) => {
            const { clock, scheduler } = setup(store);
            const stack = testStack(fresh("fifo"));
            const a = await submitted(scheduler, plan(stack));
            clock.advance(1);
            const b = await submitted(scheduler, plan(stack));
            clock.advance(1);
            const c = await submitted(scheduler, plan(stack));
            expect(await scheduler.acquire(b.id)).toMatchObject({
              outcome: "waiting",
              reason: "not-head",
            });
            expect((await store.getJob(b.id))?.status).toBe("WAITING_LEASE");
            expect(await scheduler.acquire(a.id)).toMatchObject({
              outcome: "acquired",
              job: { status: "STARTING", fencingToken: 1 },
            });
            expect(await scheduler.acquire(a.id)).toMatchObject({
              outcome: "acquired",
            });
            expect(await scheduler.acquire(c.id)).toMatchObject({
              outcome: "waiting",
              reason: "not-head",
            });
            expect(await scheduler.acquire(b.id)).toMatchObject({
              outcome: "waiting",
              reason: "held",
            });
            expect((await store.getLease(stack.name))?.holder).toEqual({
              jobId: a.id,
              acquiredAt: clock.now(),
              expiresAt: clock.now() + 61_000,
            });
            await runPlanAfterAcquire(scheduler, a.id, 1);
            expect(await store.getLease(stack.name)).toEqual({
              stack: stack.name,
              fencingToken: 1,
            });
            expect(await scheduler.acquire(b.id)).toMatchObject({
              outcome: "acquired",
              job: { fencingToken: 2 },
            });
            await runPlanAfterAcquire(scheduler, b.id, 2);
            expect(await scheduler.acquire(c.id)).toMatchObject({
              outcome: "acquired",
              job: { fencingToken: 3 },
            });
            expect(await store.listQueue(stack.name)).toEqual([]);
          }),
      );
      async function runPlanAfterAcquire(
        scheduler: Scheduler,
        id: string,
        token: number,
      ) {
        expect((await scheduler.start(id, token)).ok).toBe(true);
        expect(
          await scheduler.finish(
            id,
            token,
            { type: "plan.completed", fencingToken: token },
            { plan: PLAN_RESULT },
          ),
        ).toMatchObject({ ok: true });
      }

      it("runs parallel plans outside the lease", { timeout }, () =>
        using(async (store) => {
          const { scheduler } = setup(store);
          const stack = testStack(fresh("par"), "parallel");
          const holder = await submitted(scheduler, {
            ...plan(stack),
            kind: "auto",
          });
          const [p1, p2] = [
            await submitted(scheduler, plan(stack)),
            await submitted(scheduler, plan(stack)),
          ];
          expect(holder.queueKey).toBeUndefined();
          expect(p1.queueKey).toBeUndefined();
          for (const job of [holder, p1, p2])
            expect(await scheduler.acquire(job.id)).toMatchObject({
              outcome: "acquired",
              job: { fencingToken: 0 },
            });
          expect(await store.getLease(stack.name)).toBeNull();
          expect((await scheduler.start(p1.id, 0)).ok).toBe(true);
          expect((await scheduler.start(p2.id, 0)).ok).toBe(true);
          expect(
            await scheduler.finish(
              p2.id,
              0,
              { type: "plan.completed", fencingToken: 0 },
              { plan: PLAN_RESULT },
            ),
          ).toMatchObject({ ok: true });
          expect(await store.listValidPlans(stack.name)).toEqual([p2.planId]);
        }),
      );

      it(
        "coalesces a queued plan for the same source into the newer one",
        { timeout },
        () =>
          using(async (store) => {
            const { clock, scheduler } = setup(store);
            const stack = testStack(fresh("co"), "coalesce");
            const running = await submitted(scheduler, plan(stack, "x"));
            expect((await scheduler.acquire(running.id)).outcome).toBe(
              "acquired",
            );
            clock.advance(1);
            const older = await submitted(scheduler, plan(stack, "a"));
            clock.advance(1);
            const other = await submitted(scheduler, plan(stack, "b"));
            clock.advance(1);
            const result = await scheduler.submit(plan(stack, "a"));
            expect(result).toMatchObject({ ok: true, replaced: [older.id] });
            const newer = (result as { job: JobRecord }).job;
            expect(await store.getJob(older.id)).toMatchObject({
              status: "CANCELLED",
              replacedBy: newer.id,
              outcome: { reason: "coalesced" },
            });
            expect(
              (await store.listQueue(stack.name)).map((e) => e.jobId),
            ).toEqual([newer.id, other.id]);
            expect(await scheduler.acquire(older.id)).toMatchObject({
              outcome: "not-waiting",
            });
            // A serialized plan is never coalesced.
            const serial = testStack(fresh("se"));
            const first = await submitted(scheduler, plan(serial, "a"));
            expect(await scheduler.submit(plan(serial, "a"))).toMatchObject({
              ok: true,
              replaced: [],
            });
            expect((await store.getJob(first.id))?.status).toBe("QUEUED");
          }),
      );

      it(
        "makes every other plan stale when an apply succeeds",
        { timeout },
        () =>
          using(async (store) => {
            const { clock, scheduler } = setup(store);
            const stack = testStack(fresh("stale"));
            const p1 = await submitted(scheduler, plan(stack, "s1"));
            await runPlan(scheduler, p1);
            const p2 = await submitted(scheduler, plan(stack, "s2"));
            await runPlan(scheduler, p2);
            const p3 = await submitted(scheduler, plan(stack, "s3"));
            await runPlan(scheduler, p3, false);
            expect(
              await scheduler.submit({
                ...plan(stack),
                kind: "apply",
                planId: p3.planId,
              }),
            ).toMatchObject({ ok: false, reason: "plan-not-armed" });
            const a1 = await submitted(scheduler, {
              stack,
              kind: "apply",
              requester: ALICE,
              timeoutMs: 60_000,
              planId: p1.planId,
            });
            expect(a1.sha).toBe("s1");
            clock.advance(1);
            const a2 = await submitted(scheduler, {
              stack,
              kind: "apply",
              requester: ALICE,
              timeoutMs: 60_000,
              planId: p2.planId,
            });
            expect(await runApply(scheduler, a1)).toMatchObject({
              ok: true,
              job: { status: "SUCCEEDED" },
            });
            expect(await store.getStackState(stack.name)).toMatchObject({
              generation: 1,
              lastAppliedSha: "s1",
            });
            expect(await store.getPlan(p1.planId as string)).toMatchObject({
              state: "applied",
              closedBy: a1.id,
            });
            expect(await store.getJob(p1.id)).toMatchObject({
              status: "SUCCEEDED",
            });
            for (const job of [p2, p3]) {
              expect(await store.getPlan(job.planId as string)).toMatchObject({
                state: "stale",
              });
              expect(await store.getJob(job.id)).toMatchObject({
                status: "STALE",
              });
            }
            expect(await store.listValidPlans(stack.name)).toEqual([]);
            expect(await scheduler.acquire(a2.id)).toMatchObject({
              outcome: "stale",
              job: { status: "STALE" },
            });
            expect(await store.listQueue(stack.name)).toEqual([]);
            expect(
              await scheduler.submit({
                stack,
                kind: "apply",
                requester: ALICE,
                timeoutMs: 60_000,
                planId: p2.planId,
              }),
            ).toMatchObject({ ok: false, reason: "plan-not-current" });
            expect(await scheduler.planCurrent(p2.planId as string)).toBe(
              false,
            );
            // A plan made after the apply is current.
            const p4 = await submitted(scheduler, plan(stack, "s4"));
            await runPlan(scheduler, p4);
            expect(await scheduler.planCurrent(p4.planId as string)).toBe(true);
            expect(await store.getPlan(p4.planId as string)).toMatchObject({
              generation: 1,
            });
          }),
      );

      it(
        "never treats a parallel plan that overlapped an apply as current",
        { timeout },
        () =>
          using(async (store) => {
            const { scheduler } = setup(store);
            const stack = testStack(fresh("pstale"), "parallel");
            const base = await submitted(scheduler, plan(stack));
            expect((await scheduler.acquire(base.id)).outcome).toBe("acquired");
            await runPlanAfterAcquire(scheduler, base.id, 0);
            for (const type of [
              "gate.opened",
              "approval.met",
              "credentials.met",
            ] as const)
              await scheduler.advance(base.id, { type });
            const overlapping = await submitted(scheduler, plan(stack));
            expect((await scheduler.acquire(overlapping.id)).outcome).toBe(
              "acquired",
            );
            expect((await scheduler.start(overlapping.id, 0)).ok).toBe(true);
            const apply = await submitted(scheduler, {
              stack,
              kind: "apply",
              requester: ALICE,
              timeoutMs: 60_000,
              planId: base.planId,
            });
            expect(await runApply(scheduler, apply)).toMatchObject({
              ok: true,
            });
            expect(
              await scheduler.finish(
                overlapping.id,
                0,
                { type: "plan.completed", fencingToken: 0 },
                { plan: PLAN_RESULT },
              ),
            ).toMatchObject({ ok: true });
            expect(
              await store.getPlan(overlapping.planId as string),
            ).toMatchObject({ state: "valid", generation: 0 });
            expect(
              await scheduler.planCurrent(overlapping.planId as string),
            ).toBe(false);
            expect(await scheduler.sweepStale(stack.name)).toEqual([
              overlapping.planId,
            ]);
            expect((await store.getJob(overlapping.id))?.status).toBe("STALE");
          }),
      );

      it(
        "runs an auto job through both phases with two leases",
        { timeout },
        () =>
          using(async (store) => {
            const { scheduler } = setup(store);
            const stack = testStack(fresh("auto"));
            const job = await submitted(scheduler, {
              ...plan(stack),
              kind: "auto",
            });
            await runPlan(scheduler, job, false);
            for (const type of [
              "approval.met",
              "credentials.met",
              "apply.queued",
            ] as const)
              expect((await scheduler.advance(job.id, { type })).ok).toBe(true);
            expect(
              (await store.listQueue(stack.name)).map((e) => [
                e.jobId,
                e.phase,
              ]),
            ).toEqual([[job.id, "apply"]]);
            expect(await runApply(scheduler, job)).toMatchObject({
              ok: true,
              job: { status: "SUCCEEDED", phase: "apply", fencingToken: 2 },
            });
            expect(await store.getPlan(job.planId as string)).toMatchObject({
              state: "applied",
            });
            expect(await store.getStackState(stack.name)).toMatchObject({
              generation: 1,
              lastAppliedSha: "sha-1",
            });
          }),
      );

      it(
        "fences a holder whose lease expired and was taken over",
        { timeout },
        () =>
          using(async (store) => {
            const { clock, scheduler } = setup(store);
            const stack = testStack(fresh("fence"));
            const a = await submitted(scheduler, {
              ...plan(stack),
              timeoutMs: 5_000,
            });
            const b = await submitted(scheduler, plan(stack));
            const c = await submitted(scheduler, plan(stack));
            expect((await scheduler.acquire(a.id)).outcome).toBe("acquired");
            expect((await scheduler.start(a.id, 1)).ok).toBe(true);
            clock.advance(6_000); // the hard deadline plus the 1 s margin
            expect(await scheduler.acquire(b.id)).toMatchObject({
              outcome: "waiting",
              reason: "held",
            });
            clock.advance(1);
            expect(await scheduler.acquire(b.id)).toMatchObject({
              outcome: "acquired",
              job: { fencingToken: 2 },
            });
            expect(await store.getStackState(stack.name)).toMatchObject({
              attention: { reason: "lease-expired", jobId: a.id },
            });
            expect(
              await scheduler.finish(
                a.id,
                1,
                { type: "plan.completed", fencingToken: 1 },
                { plan: PLAN_RESULT },
              ),
            ).toMatchObject({ ok: false, reason: "fenced" });
            expect(
              await scheduler.finish(
                a.id,
                2,
                { type: "plan.completed", fencingToken: 2 },
                { plan: PLAN_RESULT },
              ),
            ).toMatchObject({ ok: false, reason: "fenced" });
            expect(
              await scheduler.finish(a.id, 1, {
                type: "failed",
                fencingToken: 1,
              }),
            ).toMatchObject({ ok: true, job: { status: "FAILED" } });
            expect((await store.getLease(stack.name))?.holder?.jobId).toBe(
              b.id,
            );
            expect(await store.listValidPlans(stack.name)).toEqual([]);
            // A holder that never started is fenced at start once its lease is taken over.
            clock.advance(61_001);
            expect(await scheduler.acquire(c.id)).toMatchObject({
              outcome: "acquired",
              job: { fencingToken: 3 },
            });
            expect(await scheduler.start(b.id, 2)).toMatchObject({
              ok: false,
              reason: "fenced",
            });
            expect(await scheduler.start(b.id, 3)).toMatchObject({
              ok: false,
              reason: "fenced",
            });
            expect((await scheduler.start(c.id, 3)).ok).toBe(true);
            const audit = (await store.listAudit(stack.name)).events.filter(
              (e) => e.type === "lease.acquired",
            );
            expect(audit.map((e) => e.data)).toEqual([
              { fencingToken: 1, expiresAt: expect.any(Number) },
              {
                fencingToken: 2,
                expiresAt: expect.any(Number),
                tookOverFrom: a.id,
              },
              {
                fencingToken: 3,
                expiresAt: expect.any(Number),
                tookOverFrom: b.id,
              },
            ]);
          }),
      );

      it(
        "refuses a success write after the lease expired, even before a takeover",
        { timeout },
        () =>
          using(async (store) => {
            const { clock, scheduler } = setup(store);
            const stack = testStack(fresh("late"));
            const a = await submitted(scheduler, {
              ...plan(stack),
              timeoutMs: 5_000,
            });
            expect((await scheduler.acquire(a.id)).outcome).toBe("acquired");
            expect((await scheduler.start(a.id, 1)).ok).toBe(true);
            clock.advance(6_001);
            expect(
              await scheduler.finish(
                a.id,
                1,
                { type: "plan.completed", fencingToken: 1 },
                { plan: PLAN_RESULT },
              ),
            ).toMatchObject({ ok: false, reason: "fenced" });
            expect(
              await scheduler.finish(
                a.id,
                1,
                { type: "timed.out", fencingToken: 1 },
                { lock: { mayBeHeld: true } },
              ),
            ).toMatchObject({ ok: true, job: { status: "TIMED_OUT" } });
            expect(await store.getLease(stack.name)).toEqual({
              stack: stack.name,
              fencingToken: 1,
            });
            expect(
              (await store.getStackState(stack.name))?.attention,
            ).toMatchObject({ reason: "lock-may-be-held", jobId: a.id });
          }),
      );

      it(
        "blocks applies while the stack needs attention until a force-unlock job clears it",
        { timeout },
        () =>
          using(async (store) => {
            const { clock, scheduler } = setup(store);
            const stack = testStack(fresh("lost"));
            const p = await submitted(scheduler, plan(stack));
            await runPlan(scheduler, p);
            const failing = await submitted(scheduler, plan(stack));
            clock.advance(1);
            const apply = await submitted(scheduler, {
              stack,
              kind: "apply",
              requester: ALICE,
              timeoutMs: 60_000,
              planId: p.planId,
            });
            expect(
              await scheduler.requestUnlock(stack, ALICE, 60_000),
            ).toMatchObject({ ok: false, reason: "not-needed" });
            expect((await scheduler.acquire(failing.id)).outcome).toBe(
              "acquired",
            );
            expect((await scheduler.start(failing.id, 2)).ok).toBe(true);
            expect(
              await scheduler.finish(
                failing.id,
                2,
                { type: "timed.out", fencingToken: 2 },
                { lock: { mayBeHeld: true, id: "6a9b-lock" } },
              ),
            ).toMatchObject({ ok: true, job: { status: "TIMED_OUT" } });
            const state = await store.getStackState(stack.name);
            expect(state?.attention).toMatchObject({
              reason: "lock-may-be-held",
              jobId: failing.id,
              lockId: "6a9b-lock",
            });
            expect(
              await scheduler.submit({
                stack,
                kind: "apply",
                requester: ALICE,
                timeoutMs: 60_000,
                planId: p.planId,
              }),
            ).toMatchObject({ ok: false, reason: "needs-attention" });
            expect(
              await scheduler.submit({ ...plan(stack), kind: "auto" }),
            ).toMatchObject({ ok: false, reason: "needs-attention" });
            expect(await scheduler.acquire(apply.id)).toMatchObject({
              outcome: "waiting",
              reason: "needs-attention",
            });
            const unlock = await scheduler.requestUnlock(stack, ALICE, 60_000);
            expect(unlock).toMatchObject({
              ok: true,
              job: {
                kind: "unlock",
                phase: "apply",
                unlock: {
                  attentionId: state?.attention?.id,
                  lockId: "6a9b-lock",
                },
              },
            });
            const unlockJob = (unlock as { job: JobRecord }).job;
            expect(
              await scheduler.requestUnlock(stack, ALICE, 60_000),
            ).toMatchObject({ ok: false, reason: "unlock-pending" });
            expect(
              (await store.listQueue(stack.name)).map((e) => e.jobId),
            ).toEqual([unlockJob.id, apply.id]);
            expect(await scheduler.acquire(apply.id)).toMatchObject({
              outcome: "waiting",
              reason: "not-head",
            });
            expect(await runApply(scheduler, unlockJob)).toMatchObject({
              ok: true,
              job: { status: "SUCCEEDED" },
            });
            expect(await store.getStackState(stack.name)).toMatchObject({
              generation: 0,
            });
            expect(
              (await store.getStackState(stack.name))?.attention,
            ).toBeUndefined();
            expect(await runApply(scheduler, apply)).toMatchObject({
              ok: true,
              job: { status: "SUCCEEDED" },
            });
            expect((await store.getStackState(stack.name))?.generation).toBe(1);
          }),
      );

      it(
        "lets plans go past applies blocked by attention, never past another plan or an unlock job",
        { timeout },
        () =>
          using(async (store) => {
            const { clock, scheduler } = setup(store);
            const stack = testStack(fresh("pass"));
            const p = await submitted(scheduler, plan(stack));
            await runPlan(scheduler, p);
            clock.advance(1);
            const apply = await submitted(scheduler, {
              stack,
              kind: "apply",
              requester: ALICE,
              timeoutMs: 60_000,
              planId: p.planId,
            });
            await scheduler.markNeedsAttention(stack.name, {
              jobId: p.id,
              lockId: "lock-1",
            });
            clock.advance(1);
            const first = await submitted(scheduler, plan(stack, "sha-2"));
            clock.advance(1);
            const second = await submitted(scheduler, plan(stack, "sha-3"));
            expect(await scheduler.acquire(apply.id)).toMatchObject({
              outcome: "waiting",
              reason: "needs-attention",
            });
            // Another plan ahead is never gone past.
            expect(await scheduler.acquire(second.id)).toMatchObject({
              outcome: "waiting",
              reason: "not-head",
            });
            await runPlan(scheduler, first, false);
            await runPlan(scheduler, second, false);
            expect(
              (await store.listQueue(stack.name)).map((e) => e.jobId),
            ).toEqual([apply.id]);
            // An unlock job goes to the front and is never gone past.
            const unlock = (await scheduler.requestUnlock(
              stack,
              ALICE,
              60_000,
            )) as { ok: true; job: JobRecord };
            clock.advance(1);
            const third = await submitted(scheduler, plan(stack, "sha-4"));
            expect(await scheduler.acquire(third.id)).toMatchObject({
              outcome: "waiting",
              reason: "not-head",
            });
            expect(await runApply(scheduler, unlock.job)).toMatchObject({
              ok: true,
              job: { status: "SUCCEEDED" },
            });
            // With the attention cleared, strict FIFO again: the plan waits behind the apply.
            expect(await scheduler.acquire(third.id)).toMatchObject({
              outcome: "waiting",
              reason: "not-head",
            });
          }),
      );

      it("uses a stack's backstop margin for the lease", { timeout }, () =>
        using(async (store) => {
          const { clock, scheduler } = setup(store);
          const stack = testStack(fresh("margin"), "serialize", {
            backstopMarginMs: 120_000,
          });
          const job = await submitted(scheduler, plan(stack));
          const acquired = await scheduler.acquire(job.id);
          expect(acquired.outcome).toBe("acquired");
          expect((await store.getLease(stack.name))?.holder?.expiresAt).toBe(
            clock.now() + 60_000 + 120_000,
          );
          const plain = testStack(fresh("margin"));
          const other = await submitted(scheduler, plan(plain));
          await scheduler.acquire(other.id);
          expect((await store.getLease(plain.name))?.holder?.expiresAt).toBe(
            clock.now() + 60_000 + 1_000,
          );
        }),
      );

      it(
        "marks a stack when an apply finds an expired lease, and the unlock job takes it over",
        { timeout },
        () =>
          using(async (store) => {
            const { clock, scheduler } = setup(store);
            const stack = testStack(fresh("reap"));
            const p = await submitted(scheduler, plan(stack));
            await runPlan(scheduler, p);
            const crashed = await submitted(scheduler, {
              ...plan(stack),
              timeoutMs: 1_000,
            });
            clock.advance(1);
            const apply = await submitted(scheduler, {
              stack,
              kind: "apply",
              requester: ALICE,
              timeoutMs: 60_000,
              planId: p.planId,
            });
            expect((await scheduler.acquire(crashed.id)).outcome).toBe(
              "acquired",
            );
            clock.advance(2_001);
            expect(await scheduler.acquire(apply.id)).toMatchObject({
              outcome: "waiting",
              reason: "needs-attention",
            });
            expect(await store.getLease(stack.name)).toEqual({
              stack: stack.name,
              fencingToken: 2,
            });
            expect(
              (await store.getStackState(stack.name))?.attention,
            ).toMatchObject({ reason: "lease-expired", jobId: crashed.id });
            const unlock = (await scheduler.requestUnlock(
              stack,
              ALICE,
              60_000,
            )) as { ok: true; job: JobRecord };
            expect(await runApply(scheduler, unlock.job)).toMatchObject({
              ok: true,
              job: { fencingToken: 3 },
            });
            expect(await runApply(scheduler, apply)).toMatchObject({
              ok: true,
              job: { fencingToken: 4 },
            });
          }),
      );

      it(
        "times out a job that waited longer than the queue timeout",
        { timeout },
        () =>
          using(async (store) => {
            const { clock, scheduler } = setup(store);
            const stack = testStack(fresh("qt"), "serialize", {
              queueTimeoutMs: 1_000,
            });
            const a = await submitted(scheduler, plan(stack));
            const b = await submitted(scheduler, plan(stack));
            expect((await scheduler.acquire(a.id)).outcome).toBe("acquired");
            clock.advance(1_001);
            expect(await scheduler.acquire(b.id)).toMatchObject({
              outcome: "timed-out",
              job: {
                status: "TIMED_OUT",
                outcome: { reason: "queue-timeout" },
              },
            });
            expect(await store.listQueue(stack.name)).toEqual([]);
            expect(
              await scheduler.advance(a.id, { type: "cancelled" }),
            ).toMatchObject({ ok: false, reason: "leased" });
          }),
      );

      it(
        "cancels waiting and gated jobs and drops their queue entries",
        { timeout },
        () =>
          using(async (store) => {
            const { scheduler } = setup(store);
            const stack = testStack(fresh("cancel"));
            const p = await submitted(scheduler, plan(stack));
            await runPlan(scheduler, p, false);
            const q = await submitted(scheduler, plan(stack));
            expect(
              await scheduler.advance(q.id, { type: "cancelled" }),
            ).toMatchObject({ ok: true, job: { status: "CANCELLED" } });
            expect(await store.listQueue(stack.name)).toEqual([]);
            expect(
              await scheduler.advance(p.id, { type: "cancelled" }),
            ).toMatchObject({ ok: true, job: { status: "CANCELLED" } });
            expect(
              await scheduler.advance(p.id, { type: "cancelled" }),
            ).toMatchObject({ ok: false, reason: "terminal" });
            expect(await scheduler.acquire("missing")).toEqual({
              outcome: "missing",
            });
          }),
      );
    });

    describe("concurrency", () => {
      it(
        "never lets leased phases overlap on a stack, across takeovers and stale tokens",
        { timeout: Math.max(timeout, 120_000) },
        () =>
          using(async (store) => {
            const report = await runConcurrencyScenario(store, {
              ...options.concurrency,
              stackPrefix: fresh("cc"),
            });
            expect(report.violations).toEqual([]);
            expect(report.zombieAccepted).toBe(0);
            expect(report.zombieRefused).toBeGreaterThan(0);
            expect(report.takeovers).toBeGreaterThan(0);
            expect(report.applies).toBeGreaterThan(0);
            for (const [stack, tokens] of report.grants) {
              expect(tokens.length, stack).toBeGreaterThan(1);
              expect(
                [...tokens].sort((a, b) => a - b),
                stack,
              ).toEqual(tokens.map((_, i) => i + 1));
            }
            expect(report.consistency).toEqual([]);
          }),
      );
    });
  });
}

export interface ConcurrencyOptions {
  stacks?: number;
  workersPerStack?: number;
  jobsPerWorker?: number;
  seed?: number;
  /** Probabilities that a lease grant's holder crashes (never finishes) or keeps writing after expiry. */
  crashRate?: number;
  zombieRate?: number;
  maxPolls?: number;
  stackPrefix?: string;
}

export interface ConcurrencyReport {
  /** Moments where two holders worked on one stack before either's deadline. */
  violations: string[];
  /** Fencing tokens granted per stack, in the order the holders saw them. */
  grants: Map<string, number[]>;
  zombieRefused: number;
  zombieAccepted: number;
  takeovers: number;
  crashes: number;
  applies: number;
  stale: number;
  unlocks: number;
  starved: number;
  /** Store invariants that failed after the run. */
  consistency: string[];
}

/**
 * Many workers per stack, each submitting a plan, arming it and applying it, all concurrently
 * over one store with a shared virtual clock. Every lease grant has a behaviour: normal (work,
 * then finish before the deadline), crash (never finish, so the lease expires and the next
 * acquirer takes it over) or zombie (keep working past the lease's expiry, then try a success
 * write with the stale token, which must be refused). The first grant on each stack crashes and
 * the second is a zombie, so takeovers and stale tokens always occur.
 *
 * Overlap is checked where it matters: an honest holder works only before its hard deadline, and
 * at every work step no other holder may be working whose deadline has not passed. A store that
 * granted a lease to two jobs at once (or let a takeover happen before `expiresAt`) shows up as a
 * violation.
 */
export async function runConcurrencyScenario(
  store: Store,
  options: ConcurrencyOptions = {},
): Promise<ConcurrencyReport> {
  const seed = options.seed ?? 20261223;
  const random = seededRandom(seed);
  const clock = new VirtualClock();
  const prefix = options.stackPrefix ?? "cc";
  const ids = new SequentialIds(`${prefix}j`);
  const TIMEOUT = 150;
  const MARGIN = 30;
  const scheduler = new Scheduler({
    store,
    clock,
    ids,
    backstopMarginMs: MARGIN,
    maxAttempts: 64,
  });
  const maxPolls = options.maxPolls ?? 4000;
  const modes = ["serialize", "coalesce", "parallel"] as const;
  const stacks = Array.from({ length: options.stacks ?? 3 }, (_, i) =>
    testStack(`${prefix}-${i}`, modes[i % modes.length], {
      maxTimeoutMs: TIMEOUT,
      queueTimeoutMs: 1_000_000,
    }),
  );
  const report: ConcurrencyReport = {
    violations: [],
    grants: new Map(stacks.map((s) => [s.name, []])),
    zombieRefused: 0,
    zombieAccepted: 0,
    takeovers: 0,
    crashes: 0,
    applies: 0,
    stale: 0,
    unlocks: 0,
    starved: 0,
    consistency: [],
  };
  const working = new Map<string, { jobId: string; deadline: number }>();
  const unlocking = new Set<string>();
  const tick = () => clock.advance(1 + Math.floor(random() * 3));
  const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const crashRate = options.crashRate ?? 0.1;
  const zombieRate = options.zombieRate ?? 0.1;

  function behaviour(stack: string): "normal" | "crash" | "zombie" {
    const n = (report.grants.get(stack) as number[]).length;
    if (n === 0) return "crash";
    if (n === 1) return "zombie";
    const r = random();
    return r < crashRate
      ? "crash"
      : r < crashRate + zombieRate
        ? "zombie"
        : "normal";
  }

  async function waitForLease(jobId: string): Promise<JobRecord | undefined> {
    for (let poll = 0; poll < maxPolls; poll++) {
      const result = await scheduler.acquire(jobId);
      if (result.outcome === "acquired") return result.job;
      if (result.outcome !== "waiting") {
        if (result.outcome === "stale") report.stale++;
        return undefined;
      }
      if (result.reason === "needs-attention") await unlock(result.job.stack);
      tick();
      await turn();
    }
    report.starved++;
    return undefined;
  }

  async function unlock(name: string): Promise<void> {
    if (unlocking.has(name)) return;
    unlocking.add(name);
    try {
      const stack = stacks.find((s) => s.name === name) as SchedulerStack;
      const requested = await scheduler.requestUnlock(stack, ALICE, TIMEOUT);
      if (!requested.ok) return;
      report.unlocks++;
      const job = await waitForLease(requested.job.id);
      if (job) await occupy(job, "normal");
    } finally {
      unlocking.delete(name);
    }
  }

  /** Hold a granted phase: start, work, finish (or crash, or misbehave). */
  async function occupy(
    job: JobRecord,
    forced?: "normal",
  ): Promise<JobRecord | undefined> {
    const token = job.fencingToken as number;
    const leased = token !== 0;
    const mode = forced ?? (leased ? behaviour(job.stack) : "normal");
    if (leased) (report.grants.get(job.stack) as number[]).push(token);
    const started = await scheduler.start(job.id, token);
    if (!started.ok) {
      await scheduler.finish(job.id, token, {
        type: "failed",
        fencingToken: token,
      });
      return undefined;
    }
    if (mode === "crash") {
      report.crashes++;
      return undefined;
    }
    const deadline = job.deadline as number;
    const success =
      job.phase === "plan"
        ? ({ type: "plan.completed", fencingToken: token } as const)
        : ({ type: "apply.completed", fencingToken: token } as const);
    // Work spans several store round trips, so a wrongly granted second lease meets this one.
    const steps = 2 + Math.floor(random() * 6);
    for (let i = 0; i < steps; i++) {
      const now = clock.now();
      if (mode !== "zombie" && now >= deadline) {
        if (working.get(job.stack)?.jobId === job.id) working.delete(job.stack);
        const ended = await scheduler.finish(
          job.id,
          token,
          { type: "timed.out", fencingToken: token },
          { lock: { mayBeHeld: random() < 0.3 } },
        );
        return ended.ok ? ended.job : undefined;
      }
      if (leased && mode !== "zombie") {
        const other = working.get(job.stack);
        if (other && other.jobId !== job.id && other.deadline > now)
          report.violations.push(
            `${job.stack}: ${job.id} (token ${token}) worked at ${now} while ${other.jobId} held it until ${other.deadline}`,
          );
        working.set(job.stack, { jobId: job.id, deadline });
      }
      tick();
      for (let k = 0; k < 3; k++) await turn();
    }
    if (mode === "zombie") {
      while (clock.now() <= deadline + MARGIN) clock.advance(5);
      const late = await scheduler.finish(job.id, token, success, {
        plan: PLAN_RESULT,
      });
      if (!late.ok && late.reason === "fenced") report.zombieRefused++;
      else report.zombieAccepted++;
      await scheduler.finish(job.id, token, {
        type: "failed",
        fencingToken: token,
      });
      return undefined;
    }
    if (working.get(job.stack)?.jobId === job.id) working.delete(job.stack);
    const done = await scheduler.finish(job.id, token, success, {
      plan: PLAN_RESULT,
    });
    if (done.ok && success.type === "apply.completed" && job.kind === "apply")
      report.applies++;
    return done.ok ? done.job : undefined;
  }

  async function submit(request: Parameters<Scheduler["submit"]>[0]) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const result = await scheduler.submit(request);
      if (result.ok) return result.job;
      if (result.reason === "needs-attention") await unlock(request.stack.name);
      else if (result.reason !== "contended") return undefined;
      tick();
      await turn();
    }
    return undefined;
  }

  async function worker(stack: SchedulerStack, w: number): Promise<void> {
    for (let j = 0; j < (options.jobsPerWorker ?? 3); j++) {
      const planJob = await submit({
        stack,
        kind: "plan",
        requester: ALICE,
        timeoutMs: TIMEOUT,
        sha: `sha-${w % 2}-${j}`,
      });
      if (!planJob) continue;
      const granted = await waitForLease(planJob.id);
      const planned = granted && (await occupy(granted));
      if (planned?.status !== "PLANNED") continue;
      let armed = true;
      for (const type of [
        "gate.opened",
        "approval.met",
        "credentials.met",
      ] as const)
        armed = armed && (await scheduler.advance(planJob.id, { type })).ok;
      if (!armed) continue;
      const apply = await submit({
        stack,
        kind: "apply",
        requester: ALICE,
        timeoutMs: TIMEOUT,
        planId: planned.planId,
      });
      if (!apply) continue;
      const applying = await waitForLease(apply.id);
      if (applying) await occupy(applying);
    }
  }

  await Promise.all(
    stacks.flatMap((stack) =>
      Array.from({ length: options.workersPerStack ?? 4 }, (_, w) =>
        worker(stack, w),
      ),
    ),
  );

  for (const stack of stacks) {
    await scheduler.sweepStale(stack.name);
    const state = await store.getStackState(stack.name);
    for (const planId of await store.listValidPlans(stack.name)) {
      const plan = await store.getPlan(planId);
      if (plan?.generation !== (state?.generation ?? 0))
        report.consistency.push(
          `${stack.name}: plan ${planId} is valid at an old generation`,
        );
    }
    let after: string | undefined;
    let applied = 0;
    do {
      const page = await store.listAudit(stack.name, {
        ...(after ? { after } : {}),
        limit: 100,
      });
      for (const event of page.events) {
        if (
          event.type === "lease.acquired" &&
          (event.data as { tookOverFrom?: string } | undefined)?.tookOverFrom
        )
          report.takeovers++;
        if (
          event.type === "job.succeeded" &&
          (event.data as { event?: string } | undefined)?.event ===
            "apply.completed"
        ) {
          const job = event.jobId ? await store.getJob(event.jobId) : null;
          if (job?.kind !== "unlock") applied++;
        }
      }
      after = page.next;
    } while (after);
    if ((state?.generation ?? 0) !== applied)
      report.consistency.push(
        `${stack.name}: generation ${state?.generation ?? 0} after ${applied} applies`,
      );
  }
  return report;
}
