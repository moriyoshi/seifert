import { spawn } from "node:child_process";

/**
 * The deadline supervisor (ARCHITECTURE.md, "Timeouts"). It owns one Terraform process, spawned as
 * the leader of its own process group, and stops it in three steps:
 *
 * 1. at the soft deadline (or on cancellation, or when asked to), SIGINT to Terraform: in-flight
 *    operations finish, state is written and the lock released;
 * 2. at the hard deadline, a second SIGINT (Terraform exits at once, possibly holding the lock);
 * 3. `killGraceMs` later, SIGKILL to the whole process group (Terraform and its providers).
 *
 * When Terraform exits on its own, whatever is left in its group is killed too, so no provider
 * outlives it.
 */

export type StopStep = "none" | "interrupt" | "second-interrupt" | "kill";
export type StopReason = "deadline" | "cancelled" | "requested";

export interface SupervisedCommand {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** Epoch milliseconds. */
  softDeadline: number;
  /** Epoch milliseconds; at or after the soft deadline. */
  hardDeadline: number;
  /** Between the second SIGINT and SIGKILL (default 10 s). */
  killGraceMs?: number;
  /** After a cancellation, how long before the hard stop (default 60 s, never past the hard deadline). */
  cancelGraceMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
}

export interface SupervisedResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** The furthest stop step the supervisor took. */
  stop: StopStep;
  /** Why the first stop step was taken. */
  reason?: StopReason;
  timedOut: boolean;
  cancelled: boolean;
  /**
   * Terraform got a second interrupt or was killed, so it had no chance to release the state lock
   * or write its state.
   */
  abrupt: boolean;
}

export interface SupervisedProcess {
  readonly pid: number;
  readonly result: Promise<SupervisedResult>;
  /** The graceful stop (one SIGINT); later calls do nothing. */
  interrupt(reason?: StopReason): void;
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    // macOS answers EPERM, not ESRCH, for a group whose members have all exited but are not yet
    // reaped; the group is the runner's own, so nothing is left to signal either way.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

function signalProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export function supervise(command: SupervisedCommand): SupervisedProcess {
  if (command.hardDeadline < command.softDeadline)
    throw new Error("the hard deadline must not precede the soft deadline");
  const now = command.now ?? Date.now;
  const killGraceMs = command.killGraceMs ?? 10_000;
  const cancelGraceMs = command.cancelGraceMs ?? 60_000;
  const child = spawn(command.command, [...command.args], {
    cwd: command.cwd,
    env: { ...command.env },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stop: StopStep = "none";
  let reason: StopReason | undefined;
  let exited = false;
  const timers = new Set<NodeJS.Timeout>();
  const at = (deadline: number, action: () => void) => {
    const timer = setTimeout(
      () => {
        timers.delete(timer);
        action();
      },
      Math.max(0, deadline - now()),
    );
    timers.add(timer);
    return timer;
  };
  const clearTimers = () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };

  const pid = child.pid;
  const interrupt = (why: StopReason = "requested") => {
    if (exited || stop !== "none" || pid === undefined) return;
    stop = "interrupt";
    reason = why;
    signalProcess(pid, "SIGINT");
  };
  const hardStop = () => {
    if (exited || pid === undefined) return;
    if (stop === "none") reason = "deadline";
    if (stop === "none" || stop === "interrupt") {
      stop = "second-interrupt";
      signalProcess(pid, "SIGINT");
      at(now() + killGraceMs, () => {
        if (exited) return;
        stop = "kill";
        signalGroup(pid, "SIGKILL");
      });
    }
  };

  const result = new Promise<SupervisedResult>((resolve, reject) => {
    child.once("error", (error) => {
      clearTimers();
      reject(error);
    });
    if (pid === undefined) return;
    let hardTimer = at(command.hardDeadline, hardStop);
    at(command.softDeadline, () => interrupt("deadline"));
    const onAbort = () => {
      interrupt("cancelled");
      const cancelHard = Math.min(command.hardDeadline, now() + cancelGraceMs);
      clearTimeout(hardTimer);
      timers.delete(hardTimer);
      hardTimer = at(cancelHard, hardStop);
    };
    if (command.signal?.aborted) onAbort();
    else command.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => command.onStdout?.(chunk));
    child.stderr?.on("data", (chunk: Buffer) => command.onStderr?.(chunk));
    child.once("exit", () => {
      exited = true;
      // Nothing in Terraform's group may outlive it (and hold its pipes open).
      signalGroup(pid, "SIGKILL");
    });
    child.once("close", (exitCode, signal) => {
      exited = true;
      clearTimers();
      command.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        signal,
        stop,
        ...(reason ? { reason } : {}),
        timedOut: reason === "deadline",
        cancelled: reason === "cancelled",
        abrupt: stop === "second-interrupt" || stop === "kill",
      });
    });
  });
  return { pid: pid ?? -1, result, interrupt };
}
