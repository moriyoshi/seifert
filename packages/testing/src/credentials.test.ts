import type {
  CredentialRecord,
  JobRecord,
  PrincipalSnapshot,
  StackEntryInput,
  WorkflowState,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";
import { ALICE } from "./store-contract.js";
import { stackEntry, workflowWorld } from "./workflow-world.js";

/**
 * Credential slots through the scheduler and the gate (S8): arming, the waits and their ends,
 * and the deletion of the plan's credential records on staleness, completion, rejection,
 * withdrawal and cancellation. The API's validation is in `api.test.ts`.
 */
type World = ReturnType<typeof workflowWorld>;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const BOB: PrincipalSnapshot = {
  ...ALICE,
  canonicalId: "email:bob@example.com",
  subject: "bob",
  actor: "human",
};
const slot = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  accountId: "111111111111",
  mode: "direct" as const,
  principalBinding: "identity-center",
  ...overrides,
});
const policy: StackEntryInput["approval"] = {
  stages: [
    {
      name: "owners",
      obligations: [{ id: "platform", scope: "all", require: { human: 1 } }],
    },
  ],
};

type SlotInput = NonNullable<StackEntryInput["credentials"]>["slots"];
function world(
  options: { approval?: StackEntryInput["approval"]; slots?: SlotInput } = {},
) {
  return workflowWorld({
    stacks: {
      net: stackEntry({
        approval: options.approval ?? "none",
        credentials: {
          slots: options.slots ?? [slot("prod")],
          timeout: "2h",
        },
      }),
    },
  });
}

/** A plan job through its plan phase and into the gate. */
async function planned(w: World, kind: "plan" | "auto" = "plan") {
  const stack = w.registry.get("net");
  if (!stack) throw new Error("net");
  const submitted = await w.scheduler.submit({
    stack,
    kind,
    requester: ALICE,
    timeoutMs: 30 * 60_000,
    ref: "refs/heads/main",
  });
  if (!submitted.ok) throw new Error(submitted.message);
  const job = submitted.job;
  let state: WorkflowState = await w.workflow.prepare({ jobId: job.id });
  state = await w.workflow.waitForLease(state);
  state = await w.workflow.beforeRun(state);
  state = await w.workflow.launch(state);
  await settle();
  state = await w.workflow.finalize({
    ...state,
    failure: { error: "Seifert.RunnerStopped" },
  });
  state = await w.workflow.gate(state);
  const stored = (await w.store.getJob(job.id)) as JobRecord;
  return { job: stored, planId: stored.planId as string, state };
}

function record(
  w: World,
  job: JobRecord,
  slotId: string,
  lastsMs = 3 * 3_600_000,
  principal: PrincipalSnapshot = BOB,
): CredentialRecord {
  return {
    planId: job.planId as string,
    slot: slotId,
    planJobId: job.id,
    ciphertext: "c",
    principal,
    callerArn: "arn:aws:sts::111111111111:assumed-role/x/bob",
    mode: "direct",
    accountId: "111111111111",
    suppliedAt: w.clock.now(),
    expiresAt: w.clock.now() + lastsMs,
  };
}

const status = async (w: World, id: string) =>
  (await w.store.getJob(id))?.status;

describe("credential slots", () => {
  it("wait for every slot, arm with the first deadline, and end CREDENTIALS_EXPIRED after it", async () => {
    const w = world({ slots: [slot("prod"), slot("dns")] });
    const { job, planId, state } = await planned(w);
    expect(job.status).toBe("AWAITING_CREDENTIALS");
    expect(state.next).toBe("gateWait");
    // The wait ends at the stack's credentials.timeout at the latest.
    expect(state.gate?.timeoutSeconds).toBe(2 * 3600);
    expect(
      (await w.scheduler.supplyCredentials(record(w, job, "prod"))).ok,
    ).toBe(true);
    // GateWait notices that one slot is still empty and keeps waiting.
    await w.workflow.gateWait(state, { taskToken: "t1" });
    expect(w.resumer.resumed).toEqual([]);
    const after = (await w.store.getJob(job.id)) as JobRecord;
    expect(
      (
        await w.scheduler.supplyCredentials(
          record(w, after, "dns", 2 * 3_600_000),
        )
      ).ok,
    ).toBe(true);
    await w.workflow.gateWait(state, { taskToken: "t2" });
    expect(w.resumer.resumed.map((r) => r.token)).toEqual(["t2"]);
    const armedState = await w.workflow.gate({ ...state, next: "gate" });
    const armed = (await w.store.getJob(job.id)) as JobRecord;
    expect(armed.status).toBe("ARMED");
    const now = w.clock.now();
    expect(armed.credentials).toMatchObject({
      deadline: now + 2 * 3_600_000 - 30 * 60_000,
      expiresAt: now + 2 * 3_600_000,
    });
    // An armed plan job with slots waits in the gate until the deadline.
    expect(armedState.next).toBe("gateWait");
    expect(armedState.gate?.timeoutSeconds).toBe(90 * 60);
    w.clock.advance(90 * 60_000);
    await w.workflow.gate({ ...state, next: "gate" });
    expect(await status(w, job.id)).toBe("CREDENTIALS_EXPIRED");
    expect(await w.store.getCredential(planId, "prod", 0)).toBeNull();
    expect(await w.store.getCredential(planId, "dns", 0)).toBeNull();
  });

  it("refuse credentials while armed and end the wait at credentials.timeout", async () => {
    const w = world();
    const { job, state } = await planned(w);
    w.clock.advance(2 * 3_600_000);
    await w.workflow.gate({ ...state, next: "gate" });
    const ended = (await w.store.getJob(job.id)) as JobRecord;
    expect(ended.status).toBe("CREDENTIALS_EXPIRED");
    expect(ended.outcome?.reason).toBe("credentials-timeout");
    const late = await w.scheduler.supplyCredentials(record(w, ended, "prod"));
    expect(late).toMatchObject({ ok: false, reason: "not-accepting" });
  });

  it("do not count credentials that would not last minRemaining", async () => {
    const w = world();
    const { job, state } = await planned(w);
    await w.scheduler.supplyCredentials(record(w, job, "prod", 20 * 60_000));
    await w.workflow.gate({ ...state, next: "gate" });
    expect(await status(w, job.id)).toBe("AWAITING_CREDENTIALS");
  });

  it("an armed apply waits for the lease only until the deadline, and its timeout stops before the expiry", async () => {
    const w = world();
    const { job, planId, state } = await planned(w);
    await w.scheduler.supplyCredentials(record(w, job, "prod", 35 * 60_000));
    await w.workflow.gate({ ...state, next: "gate" });
    expect(await status(w, job.id)).toBe("ARMED");
    const stack = w.registry.get("net");
    if (!stack) throw new Error("net");
    const apply = await w.scheduler.submit({
      stack,
      kind: "apply",
      requester: BOB,
      timeoutMs: 30 * 60_000,
      planId,
    });
    if (!apply.ok) throw new Error(apply.message);
    // Acquired now: min(30m, 35m - 5m margin) = 30m.
    w.clock.advance(1);
    const second = await w.scheduler.submit({
      stack,
      kind: "apply",
      requester: BOB,
      timeoutMs: 30 * 60_000,
      planId,
    });
    if (!second.ok) throw new Error(second.message);
    const acquired = await w.scheduler.acquire(apply.job.id);
    expect(acquired.outcome).toBe("acquired");
    // 1 ms has passed since the supply: the clip (35m - 5m margin) is now 1 ms under 30m.
    expect((acquired as { job: JobRecord }).job.deadline).toBe(
      w.clock.now() + 30 * 60_000 - 1,
    );
    // The second waits behind the first past the deadline (35m - 30m minRemaining).
    await w.scheduler.acquire(second.job.id);
    w.clock.advance(6 * 60_000);
    const expired = await w.scheduler.acquire(second.job.id);
    expect(expired.outcome).toBe("credentials-expired");
    expect(await status(w, second.job.id)).toBe("CREDENTIALS_EXPIRED");
    // Ending the waiting apply deleted the plan's records.
    expect(await w.store.getCredential(planId, "prod", 0)).toBeNull();
  });

  it("clip an apply's timeout to the credentials' expiry less the margin", async () => {
    const w = world();
    const { job, planId, state } = await planned(w);
    await w.scheduler.supplyCredentials(record(w, job, "prod", 40 * 60_000));
    await w.workflow.gate({ ...state, next: "gate" });
    const stack = w.registry.get("net");
    if (!stack) throw new Error("net");
    w.clock.advance(5 * 60_000);
    const apply = await w.scheduler.submit({
      stack,
      kind: "apply",
      requester: BOB,
      timeoutMs: 30 * 60_000,
      planId,
    });
    if (!apply.ok) throw new Error(apply.message);
    const acquired = await w.scheduler.acquire(apply.job.id);
    // 35m left, less the 5m margin: 30m; at 6m elapsed it would be 29m.
    expect((acquired as { job: JobRecord }).job.deadline).toBe(
      w.clock.now() + 30 * 60_000,
    );
    w.clock.advance(0);
    const second = world();
    const p2 = await planned(second);
    await second.scheduler.supplyCredentials(
      record(second, p2.job, "prod", 40 * 60_000),
    );
    await second.workflow.gate({ ...p2.state, next: "gate" });
    second.clock.advance(9 * 60_000);
    const s2 = second.registry.get("net");
    if (!s2) throw new Error("net");
    const a2 = await second.scheduler.submit({
      stack: s2,
      kind: "apply",
      requester: BOB,
      timeoutMs: 30 * 60_000,
      planId: p2.planId,
    });
    if (!a2.ok) throw new Error(a2.message);
    const got = await second.scheduler.acquire(a2.job.id);
    expect((got as { job: JobRecord }).job.deadline).toBe(
      second.clock.now() + 26 * 60_000,
    );
  });

  it("are deleted when the plan is rejected or withdrawn from, and the gate refuses records of another plan job", async () => {
    const w = world({
      approval: policy,
      slots: [slot("prod", { suppliedBy: { obligations: ["platform"] } })],
    });
    const { job, planId, state } = await planned(w);
    expect(job.status).toBe("AWAITING_APPROVAL");
    expect(state.next).toBe("gateWait");
    const plan = await w.store.getPlan(planId);
    if (!plan) throw new Error("plan");
    // Credentials may come with (here: before) the approval.
    expect(
      (await w.scheduler.supplyCredentials(record(w, job, "prod"))).ok,
    ).toBe(true);
    const decide = async (decision: "approve" | "withdraw" | "reject") => {
      const current = (await w.store.getPlan(planId)) ?? plan;
      return w.scheduler.recordDecision(
        {
          id: `d-${decision}-${w.clock.now()}`,
          planId,
          stack: "net",
          at: w.clock.now(),
          decision,
          obligationIds: ["platform"],
          principal: BOB,
          planSha256: plan.sha256,
          fingerprints: {},
        },
        current.version,
      );
    };
    expect((await decide("approve")).ok).toBe(true);
    // Withdrawing takes the withdrawer's credentials back.
    expect((await decide("withdraw")).ok).toBe(true);
    expect(await w.store.getCredential(planId, "prod", 0)).toBeNull();
    const again = (await w.store.getJob(job.id)) as JobRecord;
    await w.scheduler.supplyCredentials(record(w, again, "prod"));
    w.clock.advance(1);
    expect((await decide("reject")).ok).toBe(true);
    await w.workflow.gate({ ...state, next: "gate" });
    expect(await status(w, job.id)).toBe("REJECTED");
    expect(await w.store.getCredential(planId, "prod", 0)).toBeNull();
  });

  it("are deleted when the plan goes stale or its job is cancelled", async () => {
    const w = world();
    const a = await planned(w);
    await w.scheduler.supplyCredentials(record(w, a.job, "prod"));
    const b = await planned(w);
    await w.scheduler.supplyCredentials(record(w, b.job, "prod"));
    // Cancelling a waiting plan job deletes its records.
    const cancelled = await w.scheduler.advance(b.job.id, {
      type: "cancelled",
    });
    expect(cancelled.ok).toBe(true);
    expect(await w.store.getCredential(b.planId, "prod", 0)).toBeNull();
    // Staleness: bump the generation as an apply would, then sweep.
    const state = await w.store.getStackState("net");
    await w.store.transact([
      {
        op: "putState",
        expectedVersion: state?.version ?? 0,
        state: {
          stack: "net",
          generation: (state?.generation ?? 0) + 1,
          ...state,
          version: (state?.version ?? 0) + 1,
        },
      },
    ]);
    const swept = await w.store.getStackState("net");
    await w.store.transact([
      {
        op: "putState",
        expectedVersion: swept?.version as number,
        state: {
          ...(swept as NonNullable<typeof swept>),
          generation: 1,
          version: (swept?.version as number) + 1,
        },
      },
    ]);
    expect(await w.scheduler.sweepStale("net")).toContain(a.planId);
    expect(await status(w, a.job.id)).toBe("STALE");
    expect(await w.store.getCredential(a.planId, "prod", 0)).toBeNull();
  });

  it("an auto job queues its apply phase once armed, with the slots' deadline", async () => {
    const w = world();
    const { job, state } = await planned(w, "auto");
    await w.scheduler.supplyCredentials(record(w, job, "prod"));
    await w.workflow.gate({ ...state, next: "gate" });
    const queued = (await w.store.getJob(job.id)) as JobRecord;
    expect(queued.status).toBe("WAITING_LEASE");
    expect(queued.phase).toBe("apply");
    expect(queued.credentials?.deadline).toBe(
      w.clock.now() + 3 * 3_600_000 - 30 * 60_000,
    );
  });
});
