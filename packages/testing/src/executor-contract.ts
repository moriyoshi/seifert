import {
  type Executor,
  ExecutorError,
  type ExecutorJob,
  type ExecutorStatus,
  RUNNER_JOB_ID_ENV,
  RUNNER_PLAN_ID_ENV,
  RUNNER_STACK_ENV,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";

/**
 * A stand-in for the runner process inside a fake executor backend. It sees the environment the
 * executor gave it and the signals the backend sent, and behaves like the real runner: SIGTERM
 * starts its graceful stop, after which it exits 0 having written its report; SIGKILL ends it with
 * 137 at once.
 */
export class FakeRunner {
  readonly signals: ("SIGTERM" | "SIGKILL")[] = [];
  exitCode: number | undefined;
  private readonly listeners: ((code: number) => void)[] = [];

  constructor(
    readonly environment: Readonly<Record<string, string>>,
    /** How long the graceful stop takes (ms). */
    private readonly gracefulMs = 5,
  ) {}

  signal(signal: "SIGTERM" | "SIGKILL"): void {
    if (this.exitCode !== undefined) return;
    this.signals.push(signal);
    if (signal === "SIGKILL") this.exit(137);
    else setTimeout(() => this.exit(0), this.gracefulMs);
  }

  exit(code: number): void {
    if (this.exitCode !== undefined) return;
    this.exitCode = code;
    for (const listener of this.listeners.splice(0)) listener(code);
  }

  onExit(listener: (code: number) => void): void {
    if (this.exitCode !== undefined) listener(this.exitCode);
    else this.listeners.push(listener);
  }
}

/**
 * The `Executor` port contract (ARCHITECTURE.md, "Ports"; `core/executor.ts`): start passes the
 * job ID, stack and plan and is idempotent per job, `find` locates a job's run, cancel reaches the runner as SIGTERM (its graceful-stop path)
 * and nothing harder first, status follows the run to its exit, and malformed or over-long jobs
 * are refused before the backend is asked.
 */
export interface ExecutorFixture {
  executor: Executor;
  /** The `maxTimeoutSec` this fixture's executor states. */
  maxTimeoutSec: number;
  /** The fake runner the backend started for a job, once it has. */
  runner(jobId: string): FakeRunner | undefined;
  /** Runs the backend has started. */
  starts(): number;
  /** Backend requests so far. */
  requests(): number;
  /**
   * Whether `status` reports the runner's exit code (default true). Lambda has none: its status
   * comes from the runner's records.
   */
  exitCodes?: boolean;
  dispose?: () => Promise<void> | void;
}

const job = (
  jobId: string,
  overrides: Partial<ExecutorJob> = {},
): ExecutorJob => ({
  jobId,
  stack: "prod-network",
  kind: "plan",
  phase: "plan",
  planId: `plan-${jobId}`,
  timeoutMs: 60_000,
  ...overrides,
});

async function until(
  read: () => Promise<ExecutorStatus>,
  done: (status: ExecutorStatus) => boolean,
  timeoutMs = 3000,
): Promise<ExecutorStatus> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const status = await read();
    if (done(status)) return status;
    if (Date.now() > end)
      throw new Error(`executor status stuck at ${JSON.stringify(status)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function executorError(
  promise: Promise<unknown>,
): Promise<ExecutorError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ExecutorError);
    return error as ExecutorError;
  }
  throw new Error("expected an ExecutorError");
}

export function runExecutorContract(
  name: string,
  makeFixture: () => ExecutorFixture | Promise<ExecutorFixture>,
): void {
  const withFixture =
    (body: (fixture: ExecutorFixture) => Promise<void>) => async () => {
      const fixture = await makeFixture();
      try {
        await body(fixture);
      } finally {
        await fixture.dispose?.();
      }
    };

  describe(`Executor contract: ${name}`, () => {
    it(
      "starts a runner that receives the job ID and nothing it could mistake for another job",
      withFixture(async (f) => {
        const handle = await f.executor.start(job("job-1"));
        expect(handle).toMatchObject({ jobId: "job-1" });
        expect(handle.id).toBeTruthy();
        expect(JSON.parse(JSON.stringify(handle))).toEqual(handle);
        const runner = f.runner("job-1");
        expect(runner?.environment[RUNNER_JOB_ID_ENV]).toBe("job-1");
        expect(runner?.environment[RUNNER_STACK_ENV]).toBe("prod-network");
        expect(runner?.environment[RUNNER_PLAN_ID_ENV]).toBe("plan-job-1");
        const status = await until(
          () => f.executor.status(handle),
          (s) => s.state === "running",
        );
        expect(status.state).toBe("running");
      }),
    );

    it(
      "starts each job phase once: a second start returns the same run, another phase a new one",
      withFixture(async (f) => {
        const first = await f.executor.start(job("job-2"));
        const second = await f.executor.start(job("job-2"));
        expect(second.id).toBe(first.id);
        expect(f.starts()).toBe(1);
        const other = await f.executor.start(job("job-3"));
        expect(other.id).not.toBe(first.id);
        expect(f.starts()).toBe(2);
        const applied = await f.executor.start(
          job("job-2", { kind: "auto", phase: "apply" }),
        );
        expect(applied.id).not.toBe(first.id);
        expect(f.starts()).toBe(3);
      }),
    );

    it(
      "cancels through the runner's graceful stop (SIGTERM, never SIGKILL first)",
      withFixture(async (f) => {
        const handle = await f.executor.start(job("job-4"));
        await until(
          () => f.executor.status(handle),
          (s) => s.state === "running",
        );
        await f.executor.cancel(handle, "cancelled by test");
        const stopped = await until(
          () => f.executor.status(handle),
          (s) => s.state === "stopped",
        );
        const runner = f.runner("job-4");
        expect(runner?.signals).toEqual(["SIGTERM"]);
        expect(runner?.exitCode).toBe(0);
        if (f.exitCodes !== false) expect(stopped.exitCode).toBe(0);
        await f.executor.cancel(handle);
        expect(runner?.signals).toEqual(["SIGTERM"]);
      }),
    );

    it(
      "reports a runner that exits on its own, with its exit code",
      withFixture(async (f) => {
        const handle = await f.executor.start(job("job-5"));
        f.runner("job-5")?.exit(3);
        const status = await until(
          () => f.executor.status(handle),
          (s) => s.state === "stopped",
        );
        if (f.exitCodes !== false) expect(status.exitCode).toBe(3);
        await f.executor.cancel(handle);
        expect(f.runner("job-5")?.signals).toEqual([]);
      }),
    );

    it(
      "reports a run it does not know as gone, and cancelling it does nothing",
      withFixture(async (f) => {
        const handle = await f.executor.start(job("job-6"));
        const unknown = {
          ...handle,
          id: `${handle.id}-missing`,
          jobId: "job-missing",
        };
        expect((await f.executor.status(unknown)).state).toBe("gone");
        await f.executor.cancel(unknown);
        expect(f.runner("job-6")?.signals).toEqual([]);
      }),
    );

    it(
      "finds the run it started for a job, also once it stopped, and nothing for another job",
      withFixture(async (f) => {
        const handle = await f.executor.start(job("job-8"));
        expect(
          (await f.executor.find({ jobId: "job-8", phase: "plan" }))?.id,
        ).toBe(handle.id);
        expect(
          await f.executor.find({ jobId: "job-unknown", phase: "plan" }),
        ).toBeNull();
        expect(
          await f.executor.find({ jobId: "job-8", phase: "apply" }),
        ).toBeNull();
        f.runner("job-8")?.exit(0);
        await until(
          () => f.executor.status(handle),
          (s) => s.state === "stopped",
        );
        const found = await f.executor.find({ jobId: "job-8", phase: "plan" });
        expect(found?.id).toBe(handle.id);
        expect((await f.executor.status(found as never)).state).toBe("stopped");
        expect(
          (
            await executorError(
              f.executor.find({ jobId: "../x", phase: "plan" }),
            )
          ).code,
        ).toBe("invalid");
      }),
    );

    it(
      "refuses a malformed job or one over its limit before asking the backend",
      withFixture(async (f) => {
        const before = f.requests();
        expect((await executorError(f.executor.start(job("../x")))).code).toBe(
          "invalid",
        );
        expect(
          (
            await executorError(
              f.executor.start(job("job-7", { stack: "Prod" })),
            )
          ).code,
        ).toBe("invalid");
        expect(
          (
            await executorError(
              f.executor.start(job("job-7", { timeoutMs: 0 })),
            )
          ).code,
        ).toBe("invalid");
        expect(
          (
            await executorError(
              f.executor.start(
                job("job-7", { timeoutMs: f.maxTimeoutSec * 1000 + 1 }),
              ),
            )
          ).code,
        ).toBe("too-long");
        expect(f.requests()).toBe(before);
        expect(f.starts()).toBe(0);
        await f.executor.start(
          job("job-7", { timeoutMs: f.maxTimeoutSec * 1000 }),
        );
        expect(f.starts()).toBe(1);
      }),
    );
  });
}
