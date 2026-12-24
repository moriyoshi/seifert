import { FakeRunner, runExecutorContract } from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { type ChildLike, create, localExecutor, type Spawn } from "./index.js";

/** A spawn whose children are `FakeRunner`s: SIGTERM is the graceful stop, SIGKILL ends at once. */
function fakeSpawn() {
  const runners = new Map<string, FakeRunner>();
  const calls: {
    command: string;
    args: readonly string[];
    env: Record<string, string>;
  }[] = [];
  const spawn: Spawn = (command, args, options) => {
    calls.push({ command, args, env: options.env });
    const runner = new FakeRunner(options.env);
    runners.set(options.env.SEIFERT_JOB_ID as string, runner);
    const child: ChildLike = {
      pid: 1,
      kill: (signal) => {
        runner.signal(signal);
        return true;
      },
      on: (_event, listener) => runner.onExit((code) => listener(code, null)),
    };
    return child;
  };
  return { spawn, runners, calls };
}

const settings = {
  SEIFERT_BACKEND: "local",
  SEIFERT_REGION: "us-east-1",
  SEIFERT_STORE_PATH: "/state/store.sqlite",
  SEIFERT_BLOB_ROOT: "/state/blob",
  SEIFERT_VAULT_KEY_FILE: "/state/vault.key",
  SEIFERT_SOURCES: "{}",
  SEIFERT_WORK_ROOT: "/tmp/seifert-runs",
};
const processConfig = {
  mode: "process" as const,
  node: "/usr/bin/node",
  runner: "/opt/seifert/runner.mjs",
  terraform: "/usr/bin/terraform",
  providerMirror: "/opt/seifert/providers",
  maxTimeoutSec: 3600,
  settings,
};

runExecutorContract("executor-local", () => {
  const fake = fakeSpawn();
  const executor = create(processConfig, { spawn: fake.spawn });
  return {
    executor,
    maxTimeoutSec: 3600,
    runner: (jobId) => fake.runners.get(jobId),
    starts: () => fake.calls.length,
    requests: () => fake.calls.length,
  };
});

describe("executor-local", () => {
  it("builds the runner's environment from nothing but its settings and the job", async () => {
    const fake = fakeSpawn();
    const executor = create(processConfig, { spawn: fake.spawn });
    await executor.start({
      jobId: "job-1",
      stack: "net",
      kind: "plan",
      phase: "plan",
      planId: "plan-1",
      timeoutMs: 60_000,
    });
    expect(fake.calls[0]?.command).toBe("/usr/bin/node");
    expect(fake.calls[0]?.args).toEqual(["/opt/seifert/runner.mjs"]);
    expect(fake.calls[0]?.env).toEqual({
      ...settings,
      SEIFERT_JOB_ID: "job-1",
      SEIFERT_STACK: "net",
      SEIFERT_PLAN_ID: "plan-1",
      SEIFERT_TERRAFORM: "/usr/bin/terraform",
      SEIFERT_PROVIDER_MIRROR: "/opt/seifert/providers",
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/seifert-runs",
      TMPDIR: "/tmp/seifert-runs",
    });
  });

  it("runs the image with a read-only root in docker mode, passing values by name only", async () => {
    const fake = fakeSpawn();
    const executor = create(
      {
        mode: "docker",
        docker: "/usr/local/bin/docker",
        image: "seifert-runner:dev",
        settings,
        mounts: ["/state"],
        addHosts: ["host.docker.internal:host-gateway"],
      },
      { spawn: fake.spawn },
    );
    await executor.start({
      jobId: "job-2",
      stack: "net",
      kind: "plan",
      phase: "plan",
      timeoutMs: 60_000,
    });
    const args = fake.calls[0]?.args ?? [];
    expect(args.slice(0, 5)).toEqual([
      "run",
      "--rm",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,exec,size=1g",
    ]);
    expect(args).toContain("-e");
    expect(args.join(" ")).not.toContain("/state/vault.key");
    expect(args).toContain("/state:/state");
    expect(args.at(-1)).toBe("seifert-runner:dev");
    expect(fake.calls[0]?.env.SEIFERT_PLAN_ID).toBe("-");
  });

  it("refuses the job's own values among the static settings", () => {
    expect(() =>
      create({ ...processConfig, settings: { SEIFERT_STACK: "x" } }),
    ).toThrow(/job's own value/);
    const { settings: _settings, ...selection } = processConfig;
    expect(localExecutor(selection).manifest.capabilities.network).toBe("host");
  });
});
