import {
  handleStepEvent,
  type JobRecord,
  sourceTokenContext,
  WorkflowError,
  type WorkflowState,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";
import { ALICE } from "./store-contract.js";
import {
  cancellableRunner,
  reportingRunner,
  stackEntry,
  workflowWorld,
} from "./workflow-world.js";

type World = ReturnType<typeof workflowWorld>;

async function submitted(w: World, kind: "plan" | "auto" = "plan") {
  const stack = w.registry.get("net");
  if (!stack) throw new Error("net");
  const result = await w.scheduler.submit({
    stack,
    kind,
    requester: ALICE,
    timeoutMs: 600_000,
    ref: "refs/heads/main",
  });
  if (!result.ok) throw new Error(result.message);
  return result.job;
}

/** Prepare, WaitForLease and BeforeRun: the job is RUNNING. */
async function running(w: World, kind: "plan" | "auto" = "plan") {
  const job = await submitted(w, kind);
  let state: WorkflowState = await w.workflow.prepare({ jobId: job.id });
  expect(state.next).toBe("lease");
  state = await w.workflow.waitForLease(state);
  expect(state.next).toBe("beforeRun");
  state = await w.workflow.beforeRun(state);
  expect(state.next).toBe("run");
  return { job, state };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the job workflow's steps", () => {
  it("BeforeRun copies the runner's inputs, encrypts the source token under the job's context, and is idempotent", async () => {
    const w = workflowWorld();
    const { job, state } = await running(w);
    expect(state.run).toMatchObject({
      jobId: job.id,
      stack: "net",
      planId: job.planId,
      phase: "plan",
      runId: `${job.id}.plan`,
      executor: "ecs",
      timeoutSeconds: 660,
    });
    const stored = (await w.store.getJob(job.id)) as JobRecord;
    expect(stored.status).toBe("RUNNING");
    expect(stored.executor).toEqual({ key: "ecs" });
    expect(stored.run?.stack.terraform.version).toBe(">= 1.10");
    const ciphertext = stored.run?.sourceToken?.ciphertext as string;
    expect(
      new TextDecoder().decode(
        await w.vault.decrypt(ciphertext, sourceTokenContext(job.id)),
      ),
    ).toBe("ghs_token1");
    await expect(
      w.vault.decrypt(ciphertext, sourceTokenContext("other")),
    ).rejects.toThrow();
    // A retried BeforeRun mints nothing new and answers the same.
    const again = await w.workflow.beforeRun({
      jobId: job.id,
      next: "beforeRun",
      fencingToken: state.fencingToken,
    });
    expect(again.run).toEqual(state.run);
    expect(w.source.minted).toBe(1);
  });

  it("Finalize records the report once; a retried Finalize finds nothing left to do", async () => {
    const w = workflowWorld({ script: reportingRunner() });
    const { job, state } = await running(w);
    const launched = await w.workflow.launch(state);
    await settle();
    const done = await w.workflow.finalize({
      ...launched,
      failure: { error: "Seifert.RunnerStopped" },
    });
    expect(done.next).toBe("gate");
    expect((await w.store.getJob(job.id))?.status).toBe("PLANNED");
    expect(await w.workflow.finalize(done)).toMatchObject({ next: "gate" });
    expect((await w.workflow.gate(done)).next).toBe("done");
    expect((await w.store.getJob(job.id))?.status).toBe("ARMED");
    expect((await w.workflow.gate(done)).next).toBe("done");
  });

  it("the placeholder gate arms only approval: none; a stack that gained a policy stays PLANNED", async () => {
    const w = workflowWorld({ script: reportingRunner() });
    const { job, state } = await running(w);
    const launched = await w.workflow.launch(state);
    await settle();
    const done = await w.workflow.finalize({
      ...launched,
      failure: { error: "Seifert.RunnerStopped" },
    });
    expect((await w.store.getJob(job.id))?.status).toBe("PLANNED");
    const registry = w.registry as Map<string, unknown>;
    const entry = w.registry.get("net");
    registry.set("net", { ...entry, approval: { stages: [] } });
    expect((await w.workflow.gate(done)).next).toBe("done");
    expect((await w.store.getJob(job.id))?.status).toBe("PLANNED");
  });

  it("Finalize waits for a stopping executor before it releases the lease", async () => {
    const w = workflowWorld({ script: cancellableRunner });
    const { job, state } = await running(w);
    const launched = await w.workflow.launch(state);
    // Found through `find`, as after a timed-out `.sync` state (no handle in the state).
    const { handle: _handle, ...withoutHandle } = launched;
    const first = await w.workflow.finalize({
      ...withoutHandle,
      failure: { error: "States.Timeout" },
    });
    expect(first.next).toBe("stopWait");
    expect((await w.store.getLease("net"))?.holder?.jobId).toBe(job.id);
    await settle();
    const second = await w.workflow.finalize(first);
    expect(second.next).toBe("done");
    expect((await w.store.getJob(job.id))?.status).toBe("CANCELLED");
    expect((await w.store.getLease("net"))?.holder).toBeUndefined();
  });

  it("an unlock job runs with the source of the job that may hold the lock", async () => {
    const w = workflowWorld({ script: reportingRunner() });
    const { job: holder } = await running(w);
    const launched = await w.workflow.launch({
      jobId: holder.id,
      next: "run",
      run: (
        await w.workflow.beforeRun({
          jobId: holder.id,
          fencingToken: 1,
        })
      ).run,
    });
    void launched;
    await w.scheduler.finish(
      holder.id,
      1,
      { type: "failed", fencingToken: 1 },
      {
        lock: { mayBeHeld: true, id: "lock-9" },
      },
    );
    const stack = w.registry.get("net");
    if (!stack) throw new Error("net");
    const unlock = await w.scheduler.requestUnlock(stack, ALICE, 600_000);
    if (!unlock.ok) throw new Error(unlock.message);
    expect(unlock.job.unlock?.lockId).toBe("lock-9");
    let state = await w.workflow.prepare({ jobId: unlock.job.id });
    state = await w.workflow.waitForLease(state);
    state = await w.workflow.beforeRun(state);
    expect(state.run).toMatchObject({ planId: "-", phase: "apply" });
    const stored = (await w.store.getJob(unlock.job.id)) as JobRecord;
    expect(stored.source).toEqual(holder.source);
    expect(stored.run?.sourceToken).toBeDefined();
  });

  it("Prepare fails a job whose stack's executor is not in the deployment", async () => {
    const w = workflowWorld({
      stacks: { net: stackEntry({ executor: "codebuild" }) },
    });
    const job = await submitted(w);
    expect((await w.workflow.prepare({ jobId: job.id })).next).toBe("done");
    expect(await w.store.getJob(job.id)).toMatchObject({
      status: "FAILED",
      outcome: { reason: "executor-unknown" },
    });
  });

  it("Watch stops the executor of a job whose cancellation was requested", async () => {
    const w = workflowWorld({ script: cancellableRunner });
    const { job, state } = await running(w);
    const launched = await w.workflow.launch(state);
    expect(await w.workflow.watch(launched)).toEqual(launched);
    expect(w.executor.runs.get(`${job.id}.plan`)?.cancels).toBe(0);
    await w.scheduler.requestCancel(job.id, ALICE);
    await w.workflow.watch(launched);
    expect(w.executor.runs.get(`${job.id}.plan`)?.cancels).toBe(1);
  });

  it("a success report that comes after the lease was lost ends the job as failed", async () => {
    const w = workflowWorld({ script: reportingRunner() });
    const { job, state } = await running(w);
    const launched = await w.workflow.launch(state);
    await settle();
    // Past the lease's expiry (deadline plus the backstop margin).
    w.clock.advance(600_000 + 10 * 60_000 + 1);
    const done = await w.workflow.finalize(launched);
    expect(done.next).toBe("done");
    expect(await w.store.getJob(job.id)).toMatchObject({
      status: "FAILED",
      outcome: { reason: "lease-lost" },
    });
  });

  it("the steps function refuses an event that is not a step with a workflow state", async () => {
    const w = workflowWorld();
    await expect(
      handleStepEvent(w.workflow, { step: "rm -rf", state: { jobId: "x" } }),
    ).rejects.toBeInstanceOf(WorkflowError);
    await expect(
      handleStepEvent(w.workflow, {
        step: "prepare",
        state: { jobId: "x", extra: 1 },
      }),
    ).rejects.toBeInstanceOf(WorkflowError);
    expect(
      await handleStepEvent(w.workflow, {
        step: "prepare",
        state: { jobId: "missing" },
      }),
    ).toEqual({ jobId: "missing", next: "done" });
  });
});
