import { describe, expect, it } from "vitest";
import {
  JOB_STATUSES,
  JOB_TRANSITIONS,
  type Job,
  type JobEvent,
  newJob,
  TERMINAL_STATUSES,
  transition,
} from "./job-state.js";

function run(job: Job, ...events: JobEvent[]): Job {
  let current = job;
  for (const event of events) {
    const result = transition(current, current, event);
    if (!result.ok) throw new Error(`${event.type}: ${result.message}`);
    current = result.job;
  }
  return current;
}

describe("job state machine", () => {
  it("walks a plan job from submission to armed and applied", () => {
    const job = run(
      newJob("j1", "plan"),
      { type: "lease.wait" },
      { type: "lease.acquired", fencingToken: 7 },
      { type: "executor.started", fencingToken: 7 },
      { type: "plan.completed", fencingToken: 7 },
      { type: "gate.opened" },
      { type: "approval.met" },
      { type: "credentials.met" },
      { type: "plan.applied" },
    );
    expect(job).toMatchObject({
      status: "SUCCEEDED",
      version: 8,
      fencingToken: 7,
      phase: "plan",
    });
  });
  it("walks an auto job through both phases with a new lease", () => {
    const job = run(
      newJob("j2", "auto"),
      { type: "lease.wait" },
      { type: "lease.acquired", fencingToken: 1 },
      { type: "executor.started", fencingToken: 1 },
      { type: "plan.completed", fencingToken: 1 },
      { type: "approval.met" },
      { type: "credentials.met" },
      { type: "apply.queued" },
      { type: "lease.acquired", fencingToken: 2 },
      { type: "executor.started", fencingToken: 2 },
      { type: "apply.completed", fencingToken: 2 },
    );
    expect(job).toMatchObject({
      status: "SUCCEEDED",
      phase: "apply",
      fencingToken: 2,
    });
  });
  it("enforces compare-and-set on status and version", () => {
    const job = newJob("j", "plan");
    const stale = transition(
      job,
      { status: "QUEUED", version: 1 },
      { type: "lease.wait" },
    );
    expect(stale).toMatchObject({ ok: false, reason: "conflict" });
    const wrongStatus = transition(
      job,
      { status: "RUNNING", version: 0 },
      { type: "lease.wait" },
    );
    expect(wrongStatus).toMatchObject({ ok: false, reason: "conflict" });
  });
  it("fences writes from a runner whose lease is gone", () => {
    const running = run(
      newJob("j", "apply"),
      { type: "lease.wait" },
      { type: "lease.acquired", fencingToken: 5 },
      { type: "executor.started", fencingToken: 5 },
    );
    expect(
      transition(running, running, {
        type: "apply.completed",
        fencingToken: 4,
      }),
    ).toMatchObject({
      ok: false,
      reason: "fenced",
    });
    expect(
      transition(running, running, { type: "failed", fencingToken: 4 }),
    ).toMatchObject({
      ok: false,
      reason: "fenced",
    });
    // The orchestrator may fail or cancel without a token.
    expect(transition(running, running, { type: "cancelled" })).toMatchObject({
      ok: true,
    });
    const waiting = run(newJob("k", "plan"), { type: "lease.wait" });
    const first = run(waiting, { type: "lease.acquired", fencingToken: 3 });
    const regressed = { ...first, status: "WAITING_LEASE" as const };
    expect(
      transition(regressed, regressed, {
        type: "lease.acquired",
        fencingToken: 3,
      }),
    ).toMatchObject({ ok: false, reason: "fenced" });
  });
  it("refuses transitions out of terminal states and invalid ones", () => {
    const cancelled = run(newJob("j", "plan"), { type: "cancelled" });
    expect(
      transition(cancelled, cancelled, { type: "lease.wait" }),
    ).toMatchObject({
      ok: false,
      reason: "terminal",
    });
    const queued = newJob("q", "apply");
    expect(transition(queued, queued, { type: "approval.met" })).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    const planning = run(
      newJob("p", "apply"),
      { type: "lease.wait" },
      { type: "lease.acquired", fencingToken: 1 },
      { type: "executor.started", fencingToken: 1 },
    );
    expect(
      transition(planning, planning, {
        type: "plan.completed",
        fencingToken: 1,
      }),
    ).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });
  it("covers the gate's terminal outcomes", () => {
    const planned = run(
      newJob("j", "plan"),
      { type: "lease.wait" },
      { type: "lease.acquired", fencingToken: 1 },
      { type: "executor.started", fencingToken: 1 },
      { type: "plan.completed", fencingToken: 1 },
      { type: "gate.opened" },
    );
    expect(run(planned, { type: "approval.rejected" }).status).toBe("REJECTED");
    expect(run(planned, { type: "approval.expired" }).status).toBe(
      "APPROVAL_EXPIRED",
    );
    expect(run(planned, { type: "stale" }).status).toBe("STALE");
    const awaiting = run(planned, { type: "approval.met" });
    expect(run(awaiting, { type: "credentials.expired" }).status).toBe(
      "CREDENTIALS_EXPIRED",
    );
  });
  it("keeps the transition table consistent", () => {
    for (const rules of Object.values(JOB_TRANSITIONS))
      for (const rule of rules) {
        for (const from of rule.from)
          expect(TERMINAL_STATUSES.has(from)).toBe(false);
        expect(JOB_STATUSES).toContain(rule.to);
      }
    // Every non-terminal status can be left.
    const reachableFrom = new Set(
      Object.values(JOB_TRANSITIONS).flatMap((rules) =>
        rules.flatMap((r) => r.from),
      ),
    );
    for (const status of JOB_STATUSES)
      if (!TERMINAL_STATUSES.has(status))
        expect(reachableFrom.has(status), status).toBe(true);
  });
});

describe("the unlock job", () => {
  it("runs in the apply phase and succeeds through apply.completed", () => {
    const job = run(
      newJob("u", "unlock"),
      { type: "lease.wait" },
      { type: "lease.acquired", fencingToken: 3 },
      { type: "executor.started", fencingToken: 3 },
      { type: "apply.completed", fencingToken: 3 },
    );
    expect(job).toMatchObject({ status: "SUCCEEDED", phase: "apply" });
    const running = run(
      newJob("v", "unlock"),
      { type: "lease.wait" },
      { type: "lease.acquired", fencingToken: 1 },
      { type: "executor.started", fencingToken: 1 },
    );
    expect(
      transition(running, running, { type: "plan.completed", fencingToken: 1 }),
    ).toMatchObject({ ok: false, reason: "invalid" });
  });
});
