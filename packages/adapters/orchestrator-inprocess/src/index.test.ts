import {
  type JobRecord,
  validateDeployment,
  type WorkflowSteps,
} from "@moriyoshi/seifert-core";
import {
  ALICE,
  cancellableRunner,
  exampleDeployment,
  MemoryNotifier,
  reportingRunner,
  runOrchestratorContract,
  stackEntry,
  TREE,
  workflowWorld,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { create, inProcessOrchestrator } from "./index.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Steps that go straight to a gate and wait there, counting how often each job was prepared. */
function gateSteps(): WorkflowSteps & { prepared: Map<string, number> } {
  const prepared = new Map<string, number>();
  return {
    prepared,
    async step(step, state) {
      if (step === "prepare") {
        prepared.set(state.jobId, (prepared.get(state.jobId) ?? 0) + 1);
        return { jobId: state.jobId, next: "gate" };
      }
      if (step === "gate") return { jobId: state.jobId, next: "gateWait" };
      return { jobId: state.jobId, next: "done" };
    },
  };
}

runOrchestratorContract("orchestrator-inprocess", () => {
  const steps = gateSteps();
  const orchestrator = create({}, { steps });
  return {
    orchestrator,
    openGate: async (jobId) => {
      for (let i = 0; i < 100; i++) {
        const token = orchestrator.gateToken(jobId);
        if (token) return token;
        await tick();
      }
      throw new Error(`no gate for ${jobId}`);
    },
    inspect: async (jobId) => {
      const seen = orchestrator.inspect(jobId);
      return seen
        ? {
            state: seen.state === "running" ? "running" : "stopped",
            outcomes: seen.outcomes,
            starts: steps.prepared.get(jobId) ?? 0,
          }
        : { state: "absent", outcomes: [], starts: 0 };
    },
    dispose: async () => {
      for (const jobId of steps.prepared.keys())
        await orchestrator.stop({ jobId }, "test over");
    },
  };
});

/**
 * An engine over the whole workflow, with virtual time: every sleep advances the clock, except a
 * gate wait (over a minute), which lasts until it is resumed or `w.passGate()` lets it time out.
 */
function engine(options: Parameters<typeof workflowWorld>[0] = {}) {
  const w = workflowWorld(options);
  const waits: (() => void)[] = [];
  const orchestrator = create(
    { leasePollMs: 5000, runPollMs: 1000, stopWaitMs: 15_000 },
    {
      steps: w.workflow,
      clock: w.clock,
      sleep: async (ms, signal) => {
        if (ms > 60_000)
          return new Promise<void>((resolve) => {
            const done = () => {
              w.clock.advance(ms);
              resolve();
            };
            if (signal.aborted) return resolve();
            signal.addEventListener("abort", () => resolve(), { once: true });
            waits.push(done);
          });
        w.clock.advance(ms);
        await tick();
      },
    },
  );
  w.resumer.target = orchestrator;
  return {
    ...w,
    orchestrator,
    /** Let the pending gate waits time out (the clock moves past them). */
    passGate: () => {
      for (const done of waits.splice(0)) done();
    },
  };
}

const APPROVAL = {
  timeout: "2h",
  stages: [
    {
      name: "owners",
      obligations: [{ id: "platform", scope: "all", require: { human: 1 } }],
    },
  ],
} as const;

async function submit(
  w: ReturnType<typeof engine>,
  kind: "plan" | "auto",
  stack = "net",
): Promise<JobRecord> {
  const entry = w.registry.get(stack);
  if (!entry) throw new Error(stack);
  const submitted = await w.scheduler.submit({
    stack: entry,
    kind,
    requester: ALICE,
    timeoutMs: 600_000,
    ref: "refs/heads/main",
  });
  if (!submitted.ok) throw new Error(submitted.message);
  await w.orchestrator.start({ jobId: submitted.job.id });
  await w.orchestrator.settled(submitted.job.id);
  return (await w.store.getJob(submitted.job.id)) as JobRecord;
}

describe("orchestrator-inprocess", () => {
  it("runs a plan job through the lease, the runner and the placeholder gate to ARMED", async () => {
    const w = engine();
    const job = await submit(w, "plan");
    expect(job.status).toBe("ARMED");
    expect(job.run?.sourceToken?.ciphertext).toBeTruthy();
    expect(job.run?.stack.name).toBe("net");
    expect((await w.store.getLease("net"))?.holder).toBeUndefined();
    const plan = await w.store.getPlan(job.planId as string);
    expect(plan?.source?.digest).toBe(TREE);
  });

  it("runs an auto job into its apply phase with its plan's source digest", async () => {
    const w = engine();
    const job = await submit(w, "auto");
    expect(job.status).toBe("SUCCEEDED");
    expect(job.phase).toBe("apply");
    expect(job.source?.digest).toBe(TREE);
    expect(job.run?.plan?.sha256).toBe("1".repeat(64));
    expect(w.source.minted).toBe(2);
    expect((await w.store.getStackState("net"))?.generation).toBe(1);
  });

  it("waits in the lease loop while another job holds the lease, then times out of the queue", async () => {
    const w = engine();
    const entry = w.registry.get("net");
    if (!entry) throw new Error("net");
    const first = await w.scheduler.submit({
      stack: entry,
      kind: "plan",
      requester: ALICE,
      timeoutMs: 600_000,
      ref: "refs/heads/main",
    });
    if (!first.ok) throw new Error(first.message);
    await w.scheduler.acquire(first.job.id);
    const second = await submit(w, "plan");
    expect(second.status).toBe("TIMED_OUT");
    expect(second.outcome?.reason).toBe("queue-timeout");
  });

  it("marks the stack when the runner stopped without a report", async () => {
    const w = engine({ script: async () => {} });
    const job = await submit(w, "plan");
    expect(job.status).toBe("FAILED");
    expect(job.outcome?.reason).toBe("no-report");
    expect((await w.store.getStackState("net"))?.attention?.reason).toBe(
      "lock-may-be-held",
    );
    expect((await w.store.getLease("net"))?.holder).toBeUndefined();
  });

  it("stops a run that outlives its timeout through Finalize, and records the runner's report", async () => {
    const w = engine({ script: cancellableRunner });
    const job = await submit(w, "plan");
    expect(job.status).toBe("CANCELLED");
    const run = w.executor.runs.get(`${job.id}.plan`);
    expect(run?.cancels).toBeGreaterThan(0);
    expect((await w.store.getLease("net"))?.holder).toBeUndefined();
  });

  it("gives up on an executor that never stops: the stack needs attention, the job timed out", async () => {
    const w = engine({ script: cancellableRunner, maxStopChecks: 3 });
    w.executor.ignoreCancel = true;
    const job = await submit(w, "plan");
    expect(job.status).toBe("TIMED_OUT");
    expect(job.outcome?.reason).toBe("executor-did-not-stop");
    expect((await w.store.getStackState("net"))?.attention).toBeDefined();
  });

  it("cancels a running job on request through the runner's graceful stop", async () => {
    const w = engine({ script: cancellableRunner });
    const entry = w.registry.get("net");
    if (!entry) throw new Error("net");
    const submitted = await w.scheduler.submit({
      stack: entry,
      kind: "plan",
      requester: ALICE,
      timeoutMs: 600_000,
      ref: "refs/heads/main",
    });
    if (!submitted.ok) throw new Error(submitted.message);
    await w.orchestrator.start({ jobId: submitted.job.id });
    for (
      let i = 0;
      i < 50 && !w.executor.runs.has(`${submitted.job.id}.plan`);
      i++
    )
      await tick();
    await w.scheduler.requestCancel(submitted.job.id, ALICE, "test");
    await w.orchestrator.settled(submitted.job.id);
    const job = await w.store.getJob(submitted.job.id);
    expect(job?.status).toBe("CANCELLED");
    expect(w.clock.now() - submitted.job.submittedAt).toBeLessThan(600_000);
  });

  it("fails a job whose executor cannot start, without marking the stack", async () => {
    const w = engine({ script: reportingRunner() });
    w.executor.failStart = new Error("no capacity") as never;
    const job = await submit(w, "plan");
    expect(job.status).toBe("FAILED");
    expect(job.outcome?.reason).toBe("executor-not-started");
    expect((await w.store.getStackState("net"))?.attention).toBeUndefined();
  });

  it("waits at the approval gate until a decision resumes it, then arms and applies (auto)", async () => {
    const notifier = new MemoryNotifier();
    const w = engine({
      stacks: { net: stackEntry({ approval: structuredClone(APPROVAL) }) },
      notifier,
    });
    const entry = w.registry.get("net");
    if (!entry) throw new Error("net");
    const submitted = await w.scheduler.submit({
      stack: entry,
      kind: "auto",
      requester: ALICE,
      timeoutMs: 600_000,
      ref: "refs/heads/main",
    });
    if (!submitted.ok) throw new Error(submitted.message);
    const jobId = submitted.job.id;
    await w.orchestrator.start({ jobId });
    let job: JobRecord | null = null;
    for (let i = 0; i < 200; i++) {
      job = await w.store.getJob(jobId);
      if (job?.gate?.token) break;
      await tick();
    }
    expect(job?.status).toBe("AWAITING_APPROVAL");
    expect(job?.gate?.stages.owners).toBeDefined();
    expect(notifier.events.map((e) => e.type)).toEqual(["stage.opened"]);
    const plan = await w.store.getPlan(job?.planId as string);
    if (!plan || !job) throw new Error("plan");
    const recorded = await w.scheduler.recordDecision(
      {
        id: "dec-1",
        planId: plan.id,
        stack: "net",
        at: w.clock.now(),
        decision: "approve",
        obligationIds: ["platform"],
        principal: {
          ...ALICE,
          canonicalId: "email:bob@example.com",
          actor: "human",
        },
        planSha256: plan.sha256,
        fingerprints: {},
      },
      plan.version,
    );
    expect(recorded.ok).toBe(true);
    await w.orchestrator.resume({
      jobId,
      token: job.gate?.token as string,
      outcome: { decision: "dec-1" },
    });
    await w.orchestrator.settled(jobId);
    expect((await w.store.getJob(jobId))?.status).toBe("SUCCEEDED");
    expect(notifier.events.map((e) => e.type)).toEqual([
      "stage.opened",
      "decision.recorded",
      "gate.approved",
      "job.finished",
    ]);
  });

  it("ends a plan whose gate times out APPROVAL_EXPIRED", async () => {
    const w = engine({
      stacks: { net: stackEntry({ approval: structuredClone(APPROVAL) }) },
    });
    const entry = w.registry.get("net");
    if (!entry) throw new Error("net");
    const submitted = await w.scheduler.submit({
      stack: entry,
      kind: "plan",
      requester: ALICE,
      timeoutMs: 600_000,
      ref: "refs/heads/main",
    });
    if (!submitted.ok) throw new Error(submitted.message);
    await w.orchestrator.start({ jobId: submitted.job.id });
    for (let i = 0; i < 200; i++) {
      if ((await w.store.getJob(submitted.job.id))?.gate?.token) break;
      await tick();
    }
    w.passGate();
    await w.orchestrator.settled(submitted.job.id);
    const job = await w.store.getJob(submitted.job.id);
    expect(job?.status).toBe("APPROVAL_EXPIRED");
    expect(job?.outcome?.reason).toBe("approval-expired");
  });

  it("validates as a long-lived, process-sharing orchestrator", () => {
    const deployment = exampleDeployment();
    deployment.orchestrator = inProcessOrchestrator();
    const issues = validateDeployment(deployment);
    expect(issues.some((i) => /orchestrator/.test(i.path))).toBe(true);
  });
});
