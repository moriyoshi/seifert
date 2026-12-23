import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type SupervisedCommand, supervise } from "./supervisor.js";

/**
 * The deadline supervisor's contract test (ARCHITECTURE.md, "Runner"), against a fake `terraform`
 * written in Node. Deadlines are short and relative to the start.
 */

const FAKE = fileURLToPath(
  new URL("./test-support/fake-process.mjs", import.meta.url),
);

function run(
  mode: string,
  options: Partial<SupervisedCommand> & { soft?: number; hard?: number } = {},
) {
  const start = Date.now();
  let output = "";
  const handle = supervise({
    command: process.execPath,
    args: [FAKE, mode, ...(options.args ?? [])],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "" },
    softDeadline: start + (options.soft ?? 60_000),
    hardDeadline: start + (options.hard ?? 120_000),
    killGraceMs: options.killGraceMs ?? 300,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.cancelGraceMs === undefined
      ? {}
      : { cancelGraceMs: options.cancelGraceMs }),
    onStdout: (chunk) => {
      output += chunk.toString("utf8");
    },
  });
  return { handle, output: () => output, start };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(predicate: () => boolean, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("deadline supervisor", () => {
  it("lets a command that exits on its own finish, with its exit code", async () => {
    const { handle, output } = run("exit", { args: ["3", "plan", "-out=x"] });
    const result = await handle.result;
    expect(result).toEqual({
      exitCode: 3,
      signal: null,
      stop: "none",
      timedOut: false,
      cancelled: false,
      abrupt: false,
    });
    expect(output()).toBe('["plan","-out=x"]\n');
  });
  it("interrupts once at the soft deadline; a graceful exit is a timeout without lock risk", async () => {
    const { handle, output } = run("graceful", { soft: 300, hard: 5000 });
    const result = await handle.result;
    expect(result).toMatchObject({
      exitCode: 1,
      stop: "interrupt",
      reason: "deadline",
      timedOut: true,
      abrupt: false,
    });
    expect(output()).toContain("Gracefully shutting down");
  });
  it("sends a second interrupt at the hard deadline", async () => {
    const { handle, output, start } = run("twice", {
      soft: 200,
      hard: 600,
      killGraceMs: 5000,
    });
    const result = await handle.result;
    expect(Date.now() - start).toBeGreaterThanOrEqual(550);
    expect(result).toMatchObject({
      exitCode: 130,
      stop: "second-interrupt",
      timedOut: true,
      abrupt: true,
    });
    expect(output()).toContain("Two interrupts received");
  });
  it("kills a command that ignores SIGINT, after the kill grace", async () => {
    const { handle, output, start } = run("ignore", {
      soft: 200,
      hard: 500,
      killGraceMs: 300,
    });
    const result = await handle.result;
    expect(Date.now() - start).toBeGreaterThanOrEqual(750);
    expect(result).toMatchObject({
      exitCode: null,
      signal: "SIGKILL",
      stop: "kill",
      reason: "deadline",
      timedOut: true,
      abrupt: true,
    });
    expect(output().match(/interrupt ignored/g)).toHaveLength(2);
  });
  it("kills the whole process group, children included", async () => {
    const { handle, output } = run("spawner", {
      soft: 300,
      hard: 600,
      killGraceMs: 200,
    });
    await waitFor(() => /child \d+/.test(output()));
    const pid = Number(/child (\d+)/.exec(output())?.[1]);
    expect(alive(pid)).toBe(true);
    const result = await handle.result;
    expect(result.stop).toBe("kill");
    await waitFor(() => !alive(pid));
  });
  it("kills what a command leaves behind in its group when it exits", async () => {
    const { handle, output } = run("orphan");
    const result = await handle.result;
    expect(result).toMatchObject({ exitCode: 0, stop: "none" });
    const pid = Number(/child (\d+)/.exec(output())?.[1]);
    await waitFor(() => !alive(pid));
  });
  it("treats an abort as a graceful stop, then a hard stop after the cancel grace", async () => {
    const controller = new AbortController();
    const { handle, start } = run("ignore", {
      signal: controller.signal,
      cancelGraceMs: 300,
      killGraceMs: 200,
    });
    setTimeout(() => controller.abort(), 100);
    const result = await handle.result;
    expect(Date.now() - start).toBeLessThan(5000);
    expect(result).toMatchObject({
      stop: "kill",
      reason: "cancelled",
      cancelled: true,
      timedOut: false,
      abrupt: true,
    });
  });
  it("interrupts on request without counting as a timeout", async () => {
    const { handle, output } = run("graceful");
    await waitFor(() => output().includes("started"));
    handle.interrupt();
    handle.interrupt();
    expect(await handle.result).toMatchObject({
      stop: "interrupt",
      reason: "requested",
      timedOut: false,
      abrupt: false,
    });
  });
  it("rejects when the command cannot start", async () => {
    const handle = supervise({
      command: "/nonexistent/terraform",
      args: [],
      cwd: process.cwd(),
      env: {},
      softDeadline: Date.now() + 1000,
      hardDeadline: Date.now() + 2000,
    });
    await expect(handle.result).rejects.toThrow(/ENOENT/);
  });
});
