import {
  checkWorkflowJobId,
  type GateResumption,
  type JsonValue,
  type Orchestrator,
  OrchestratorError,
  type WorkflowHandle,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";

/**
 * The `Orchestrator` port contract (ARCHITECTURE.md, "Ports"; `core/orchestrator.ts`). The
 * fixture can make a started workflow wait at a gate (what the gate's step handler does) and
 * report what the workflow saw.
 */
export interface OrchestratorFixture {
  orchestrator: Orchestrator;
  /** Let the job's workflow reach a gate; the token the step handler would store. */
  openGate(jobId: string): Promise<string>;
  /** The workflow's state, and the outcomes its gates were resumed with, in order. */
  inspect(jobId: string): Promise<{
    state: "absent" | "running" | "stopped";
    outcomes: JsonValue[];
    starts: number;
  }>;
  dispose?: () => Promise<void> | void;
}

async function orchestratorError(
  promise: Promise<unknown>,
): Promise<OrchestratorError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OrchestratorError);
    return error as OrchestratorError;
  }
  throw new Error("expected an OrchestratorError");
}

export function runOrchestratorContract(
  name: string,
  makeFixture: () => OrchestratorFixture | Promise<OrchestratorFixture>,
): void {
  const withFixture =
    (body: (fixture: OrchestratorFixture) => Promise<void>) => async () => {
      const fixture = await makeFixture();
      try {
        await body(fixture);
      } finally {
        await fixture.dispose?.();
      }
    };

  describe(`Orchestrator contract: ${name}`, () => {
    it(
      "starts one workflow per job, idempotently",
      withFixture(async (f) => {
        const first = await f.orchestrator.start({ jobId: "job-1" });
        expect(first.jobId).toBe("job-1");
        expect(await f.orchestrator.start({ jobId: "job-1" })).toEqual(first);
        expect(await f.inspect("job-1")).toMatchObject({
          state: "running",
          starts: 1,
        });
        expect((await f.orchestrator.start({ jobId: "job-2" })).id).not.toBe(
          first.id,
        );
      }),
    );

    it(
      "resumes a waiting gate once with its token",
      withFixture(async (f) => {
        await f.orchestrator.start({ jobId: "job-3" });
        const token = await f.openGate("job-3");
        await f.orchestrator.resume({
          jobId: "job-3",
          token,
          outcome: { decision: "approved" },
        });
        expect((await f.inspect("job-3")).outcomes).toEqual([
          { decision: "approved" },
        ]);
        expect(
          (
            await orchestratorError(
              f.orchestrator.resume({
                jobId: "job-3",
                token,
                outcome: "again",
              }),
            )
          ).code,
        ).toBe("conflict");
        expect(
          (
            await orchestratorError(
              f.orchestrator.resume({
                jobId: "job-3",
                token: "nope",
                outcome: null,
              }),
            )
          ).code,
        ).toBe("not-found");
      }),
    );

    it(
      "stops a workflow; stopping a stopped or unknown one does nothing",
      withFixture(async (f) => {
        await f.orchestrator.start({ jobId: "job-4" });
        await f.orchestrator.stop({ jobId: "job-4" }, "cancelled");
        expect((await f.inspect("job-4")).state).toBe("stopped");
        await f.orchestrator.stop({ jobId: "job-4" }, "cancelled");
        await f.orchestrator.stop({ jobId: "job-unknown" }, "cancelled");
        expect((await f.inspect("job-unknown")).state).toBe("absent");
      }),
    );

    it(
      "refuses a malformed job ID",
      withFixture(async (f) => {
        for (const jobId of ["", "../x", "x".repeat(81)])
          expect(
            (await orchestratorError(f.orchestrator.start({ jobId }))).code,
          ).toBe("invalid");
      }),
    );
  });
}

/**
 * A minimal in-memory `Orchestrator` for tests and for checking the contract itself: it records
 * workflows and gates and runs nothing. `orchestrator-inprocess` (S6b) is the standalone
 * platform's real one.
 */
export class MemoryOrchestrator implements Orchestrator {
  readonly workflows = new Map<
    string,
    {
      handle: WorkflowHandle;
      state: "running" | "stopped";
      outcomes: JsonValue[];
      starts: number;
    }
  >();
  private readonly tokens = new Map<string, { jobId: string; used: boolean }>();
  private next = 0;

  async start({ jobId }: { jobId: string }): Promise<WorkflowHandle> {
    checkWorkflowJobId(jobId);
    const existing = this.workflows.get(jobId);
    if (existing) return existing.handle;
    const handle = { jobId, id: `workflow-${++this.next}` };
    this.workflows.set(jobId, {
      handle,
      state: "running",
      outcomes: [],
      starts: 1,
    });
    return handle;
  }

  /** What the gate's step handler does: wait, with a fresh token. */
  async openGate(jobId: string): Promise<string> {
    const workflow = this.workflows.get(jobId);
    if (workflow?.state !== "running")
      throw new OrchestratorError(
        "not-found",
        `no running workflow for ${jobId}`,
      );
    const token = `token-${crypto.randomUUID()}`;
    this.tokens.set(token, { jobId, used: false });
    return token;
  }

  async resume(gate: GateResumption): Promise<void> {
    checkWorkflowJobId(gate.jobId);
    const entry = this.tokens.get(gate.token);
    const workflow = this.workflows.get(gate.jobId);
    if (!entry || entry.jobId !== gate.jobId || !workflow)
      throw new OrchestratorError("not-found", "no gate waits with this token");
    if (entry.used || workflow.state !== "running")
      throw new OrchestratorError("conflict", "the gate was already resumed");
    entry.used = true;
    workflow.outcomes.push(gate.outcome);
  }

  async stop({ jobId }: { jobId: string }, _reason: string): Promise<void> {
    checkWorkflowJobId(jobId);
    const workflow = this.workflows.get(jobId);
    if (workflow) workflow.state = "stopped";
  }
}
