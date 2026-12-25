import {
  type Clock,
  checkWorkflowJobId,
  type GateResumption,
  type JsonValue,
  type Logger,
  type Orchestrator,
  OrchestratorError,
  RUN_FAILED_ERROR,
  RUN_TIMED_OUT_ERROR,
  RUNNER_STOPPED_ERROR,
  type WorkflowHandle,
  type WorkflowState,
  type WorkflowStep,
  type WorkflowSteps,
} from "@moriyoshi/seifert-core";

/** The error a workflow stopped through `Orchestrator.stop` records when it was mid-run. */
export const STOPPED_ERROR = "Seifert.Stopped";

export interface InProcessOptions {
  steps: WorkflowSteps;
  clock: Clock;
  /** Waits `ms` (the default is a timer); resolves early when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Between WaitForLease attempts (the state machine's Wait state). Default 5 s. */
  leasePollMs?: number;
  /** Between checks of a running executor (status and cancellation requests). Default 5 s. */
  runPollMs?: number;
  /** Between Finalize's checks of a stopping executor. Default 15 s. */
  stopWaitMs?: number;
  /** Attempts of a failing Finalize before the workflow gives up (Step Functions' Retry). Default 10. */
  finalizeAttempts?: number;
  /** Attempts of a failing Notify before the workflow goes on without its events. Default 10. */
  notifyAttempts?: number;
  logger?: Pick<Logger, "warn" | "error">;
}

interface Gate {
  jobId: string;
  used: boolean;
  resolve: (outcome: JsonValue) => void;
}

interface Workflow {
  handle: WorkflowHandle;
  state: "running" | "stopped" | "done";
  abort: AbortController;
  outcomes: JsonValue[];
  done: Promise<void>;
  /** The step the workflow is in or last ran. */
  step?: WorkflowStep;
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });

const STEP_OF: Partial<Record<string, WorkflowStep>> = {
  lease: "waitForLease",
  beforeRun: "beforeRun",
  finalize: "finalize",
  gate: "gate",
  gateWait: "gateWait",
  notify: "notify",
};
const nextStep = (next: string | undefined) =>
  next === undefined ? undefined : STEP_OF[next];

const failureOf = (error: unknown) => ({
  error: error instanceof Error ? error.name.slice(0, 256) || "Error" : "Error",
  cause: error instanceof Error ? error.message : String(error),
});

/**
 * The standalone platform's workflow engine: the job workflow of `core/workflow.ts` driven in
 * this process, step by step as the Step Functions state machine drives it, with timers for its
 * Wait states. The executor run goes through the `Executor` port (`launch`, then `poll` and
 * `watch` every `runPollMs`); the run's timeout is `run.timeoutSeconds`, after which Finalize
 * stops it. Any step error goes to Finalize, as the state machine's Catch blocks do. Workflows do
 * not survive the process: a job a restarted process should continue is started again (`start`
 * is idempotent per process only; Prepare routes a job found mid-way to its step).
 */
export class InProcessOrchestrator implements Orchestrator {
  private readonly workflows = new Map<string, Workflow>();
  private readonly gates = new Map<string, Gate>();
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private next = 0;

  constructor(private readonly options: InProcessOptions) {
    this.sleep = options.sleep ?? defaultSleep;
  }

  async start({ jobId }: { jobId: string }): Promise<WorkflowHandle> {
    checkWorkflowJobId(jobId);
    const existing = this.workflows.get(jobId);
    if (existing) return existing.handle;
    const handle = { jobId, id: `inprocess:${jobId}:${++this.next}` };
    const workflow: Workflow = {
      handle,
      state: "running",
      abort: new AbortController(),
      outcomes: [],
      done: Promise.resolve(),
    };
    this.workflows.set(jobId, workflow);
    workflow.done = this.run(workflow).then(
      () => {
        if (workflow.state === "running") workflow.state = "done";
      },
      (error: unknown) => {
        workflow.state = "done";
        this.options.logger?.error("workflow ended with an error", {
          jobId,
          error: failureOf(error),
        });
      },
    );
    return handle;
  }

  async resume(gate: GateResumption): Promise<void> {
    checkWorkflowJobId(gate.jobId);
    const entry = this.gates.get(gate.token);
    const workflow = this.workflows.get(gate.jobId);
    if (!entry || entry.jobId !== gate.jobId || !workflow)
      throw new OrchestratorError("not-found", "no gate waits with this token");
    if (entry.used || workflow.state !== "running")
      throw new OrchestratorError("conflict", "the gate was already resumed");
    entry.used = true;
    workflow.outcomes.push(gate.outcome);
    entry.resolve(gate.outcome);
  }

  async stop({ jobId }: { jobId: string }, _reason: string): Promise<void> {
    checkWorkflowJobId(jobId);
    const workflow = this.workflows.get(jobId);
    if (workflow?.state !== "running") return;
    workflow.state = "stopped";
    workflow.abort.abort();
    for (const gate of this.gates.values())
      if (gate.jobId === jobId && !gate.used) {
        gate.used = true;
        gate.resolve(null);
      }
  }

  /** The workflow's state and gate outcomes (for tests and the standalone platform's status). */
  inspect(jobId: string):
    | {
        state: Workflow["state"];
        outcomes: JsonValue[];
        step?: WorkflowStep;
      }
    | undefined {
    const workflow = this.workflows.get(jobId);
    return workflow
      ? {
          state: workflow.state,
          outcomes: [...workflow.outcomes],
          ...(workflow.step ? { step: workflow.step } : {}),
        }
      : undefined;
  }

  /** The open gate token of a job's workflow, when it waits at one. */
  gateToken(jobId: string): string | undefined {
    for (const [token, gate] of this.gates)
      if (gate.jobId === jobId && !gate.used) return token;
    return undefined;
  }

  /** Resolves when the job's workflow has ended. */
  async settled(jobId: string): Promise<void> {
    await this.workflows.get(jobId)?.done;
  }

  private async call(
    workflow: Workflow,
    step: WorkflowStep,
    state: WorkflowState,
    taskToken?: string,
  ): Promise<WorkflowState & { stopped?: boolean }> {
    workflow.step = step;
    return this.options.steps.step(step, state, taskToken ? { taskToken } : {});
  }

  private async run(workflow: Workflow): Promise<void> {
    const { signal } = workflow.abort;
    let state: WorkflowState = { jobId: workflow.handle.jobId };
    let step: WorkflowStep = "prepare";
    let finalizeFailures = 0;
    let notifyFailures = 0;
    const leased = () => step === "finalize";
    for (;;) {
      if (signal.aborted && !leased()) return;
      let token: string | undefined;
      let gate: Promise<JsonValue> | undefined;
      if (step === "gateWait") {
        token = `gate-${crypto.randomUUID()}`;
        const id = token;
        gate = new Promise((resolve) =>
          this.gates.set(id, {
            jobId: workflow.handle.jobId,
            used: false,
            resolve,
          }),
        );
      }
      try {
        const { stopped: _stopped, ...result } = await this.call(
          workflow,
          step,
          state,
          token,
        );
        state = result;
        finalizeFailures = 0;
        notifyFailures = 0;
        if (step === "gateWait" && gate) {
          // Like the state machine's GateWait: resumed, or the wait times out; the gate runs again.
          const seconds = state.gate?.timeoutSeconds ?? 60;
          const timer = new AbortController();
          const timeout = this.sleep(seconds * 1000, timer.signal);
          await Promise.race([gate, timeout, aborted(signal)]);
          timer.abort();
          // The token stays known (used), so a late resume is `conflict`, not `not-found`.
          const entry = token ? this.gates.get(token) : undefined;
          if (entry) entry.used = true;
          if (signal.aborted) return;
          state = { ...state, next: "gate" };
          step = "gate";
          continue;
        }
      } catch (error) {
        const entry = token ? this.gates.get(token) : undefined;
        if (entry) entry.used = true;
        if (step === "notify") {
          // The state machine's Notify retries, then goes on without the events.
          notifyFailures += 1;
          if (notifyFailures < (this.options.notifyAttempts ?? 10)) {
            await this.sleep(
              Math.min(300_000, 1000 * 2 ** notifyFailures),
              signal,
            );
            continue;
          }
          this.options.logger?.warn("notifications not delivered", {
            jobId: state.jobId,
            error: failureOf(error),
          });
          notifyFailures = 0;
          const { outbox: _o, after, ...rest } = state;
          state = { ...rest, next: after ?? "done" };
          step = nextStep(state.next) ?? "finalize";
          if (state.next === "done") return;
          continue;
        }
        if (step === "finalize") {
          finalizeFailures += 1;
          const attempts = this.options.finalizeAttempts ?? 10;
          if (finalizeFailures >= attempts) throw error;
          await this.sleep(
            Math.min(300_000, 1000 * 2 ** finalizeFailures),
            new AbortController().signal,
          );
          continue;
        }
        state = { ...state, failure: failureOf(error), next: "finalize" };
      }
      if (signal.aborted && step === "finalize" && state.next !== "stopWait")
        return;
      switch (state.next) {
        case "lease":
          step = "waitForLease";
          break;
        case "leaseWait":
          await this.sleep(this.options.leasePollMs ?? 5000, signal);
          step = "waitForLease";
          break;
        case "beforeRun":
          step = "beforeRun";
          break;
        case "run":
          state = await this.runExecutor(workflow, state);
          step = "finalize";
          break;
        case "finalize":
          step = "finalize";
          break;
        case "stopWait":
          await this.sleep(
            this.options.stopWaitMs ?? 15_000,
            new AbortController().signal,
          );
          step = "finalize";
          break;
        case "gate":
          step = "gate";
          break;
        case "gateWait":
          step = "gateWait";
          break;
        case "review": {
          // Like the state machine's Review: started, not waited for (S11a); the gate goes on.
          const request = state;
          void this.options.steps
            .step("review", request)
            .catch((error: unknown) =>
              this.options.logger?.warn("review failed", {
                jobId: request.jobId,
                error: failureOf(error),
              }),
            );
          const { review: _r, ...rest } = state;
          state = { ...rest, next: "gate" };
          step = "gate";
          break;
        }
        case "notify":
          step = "notify";
          break;
        default:
          return;
      }
    }
  }

  /** The state machine's Run state: start the runner, wait for it to stop or time out. */
  private async runExecutor(
    workflow: Workflow,
    state: WorkflowState,
  ): Promise<WorkflowState> {
    const { signal } = workflow.abort;
    let current: WorkflowState;
    try {
      const { stopped: _s, ...launched } = await this.call(
        workflow,
        "launch",
        state,
      );
      current = launched;
    } catch (error) {
      return {
        ...state,
        failure: { error: RUN_FAILED_ERROR, cause: failureOf(error).cause },
      };
    }
    if (current.next === "finalize" || !current.handle) return current;
    const timeoutAt =
      this.options.clock.now() + (current.run?.timeoutSeconds ?? 1) * 1000;
    for (;;) {
      await this.sleep(this.options.runPollMs ?? 5000, signal);
      if (signal.aborted)
        return { ...current, failure: { error: STOPPED_ERROR } };
      try {
        await this.call(workflow, "watch", current);
      } catch (error) {
        this.options.logger?.warn("watch failed", {
          jobId: current.jobId,
          error: failureOf(error),
        });
      }
      try {
        const polled = await this.call(workflow, "poll", current);
        if (polled.stopped)
          return { ...current, failure: { error: RUNNER_STOPPED_ERROR } };
      } catch (error) {
        this.options.logger?.warn("poll failed", {
          jobId: current.jobId,
          error: failureOf(error),
        });
      }
      if (this.options.clock.now() > timeoutAt)
        return { ...current, failure: { error: RUN_TIMED_OUT_ERROR } };
    }
  }
}
