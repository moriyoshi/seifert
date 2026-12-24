import { spawn as nodeSpawn } from "node:child_process";
import {
  type Clock,
  checkExecutorJob,
  type Executor,
  ExecutorError,
  type ExecutorHandle,
  type ExecutorJob,
  type ExecutorRun,
  type ExecutorStatus,
  executorRunId,
  type Logger,
  RECORD_ID,
  runnerEnvironment,
  systemClock,
} from "@moriyoshi/seifert-core";
import { z } from "zod";
import { selectionConfigSchema } from "./deployment.js";

export {
  infra,
  localExecutor,
  manifest,
  type SelectionConfig,
  selectionConfigSchema,
} from "./deployment.js";

export const EXECUTOR_ID = "executor-local";

/**
 * The standalone platform's `Executor`: each run is a child process of the standalone server,
 * the runner (`process` mode) or `docker run` of the runner image (`docker` mode).
 *
 * - The child's environment is built from nothing: the runner's static settings (`settings`,
 *   `SEIFERT_*` only), the job's three values (`runnerEnvironment`), and in process mode `PATH`
 *   and `HOME`/`TMPDIR` under the work root. In docker mode the values reach the container as
 *   `-e NAME` from the docker CLI's environment, so nothing appears on its command line.
 * - `start` is idempotent per `<jobId>.<phase>` while the server runs; `find` answers from the same
 *   table. Runs do not survive the standalone process (`shared-process-state`).
 * - `cancel` sends SIGTERM, the runner's graceful stop (the docker CLI forwards it to the
 *   container), and SIGKILL `killGraceMs` later if it is still running. The job's timeout plus the
 *   exit grace is the executor's own limit, enforced the same way.
 */
export const configSchema = z.intersection(
  selectionConfigSchema,
  z.object({
    /** The runner's static settings (`SEIFERT_*`, from the standalone platform). */
    settings: z.record(z.string().regex(/^SEIFERT_[A-Z0-9_]+$/), z.string()),
    /** Mounted read-write at the same path in docker mode (the store, the blob directory). */
    mounts: z.array(z.string().startsWith("/")).default([]),
    /** In docker mode: extra `--add-host` entries (`host.docker.internal:host-gateway`). */
    addHosts: z.array(z.string()).default([]),
    killGraceMs: z.number().int().min(1).max(600_000).default(120_000),
    exitGraceMs: z.number().int().min(0).max(600_000).default(60_000),
  }),
);
export type Config = z.input<typeof configSchema>;

/** The part of a child process the executor uses (`node:child_process` or a test fake). */
export interface ChildLike {
  readonly pid?: number | undefined;
  kill(signal: "SIGTERM" | "SIGKILL"): boolean;
  on(
    event: "exit",
    listener: (code: number | null, signal: string | null) => void,
  ): unknown;
  stdout?: {
    on(event: "data", listener: (chunk: Buffer) => void): unknown;
  } | null;
  stderr?: {
    on(event: "data", listener: (chunk: Buffer) => void): unknown;
  } | null;
}
export type Spawn = (
  command: string,
  args: readonly string[],
  options: { env: Record<string, string> },
) => ChildLike;

export interface Bindings {
  spawn?: Spawn;
  clock?: Clock;
  logger?: Pick<Logger, "info" | "warn">;
  /** Receives the runner's output lines (already redacted by the runner). */
  output?: (jobId: string, line: string) => void;
}

interface Run {
  handle: ExecutorHandle;
  child: ChildLike;
  exitCode?: number;
  stopping: boolean;
  timers: ReturnType<typeof setTimeout>[];
}

const RESERVED = new Set([
  "SEIFERT_JOB_ID",
  "SEIFERT_STACK",
  "SEIFERT_PLAN_ID",
]);

export class LocalExecutor implements Executor {
  private readonly runs = new Map<string, Run>();
  private readonly spawn: Spawn;
  private readonly clock: Clock;

  constructor(
    private readonly config: z.output<typeof configSchema>,
    private readonly bindings: Bindings = {},
  ) {
    for (const name of Object.keys(config.settings))
      if (RESERVED.has(name))
        throw new Error(
          `executor-local: ${name} is the job's own value, not a static setting`,
        );
    this.spawn =
      bindings.spawn ??
      ((command, args, options) =>
        nodeSpawn(command, [...args], {
          env: options.env,
          stdio: ["ignore", "pipe", "pipe"],
        }));
    this.clock = bindings.clock ?? systemClock;
  }

  private command(job: Record<string, string>): {
    command: string;
    args: string[];
    env: Record<string, string>;
  } {
    const values = { ...this.config.settings, ...job };
    if (this.config.mode === "process") {
      const work = this.config.settings.SEIFERT_WORK_ROOT ?? "/tmp/seifert";
      return {
        command: this.config.node ?? process.execPath,
        args: [this.config.runner],
        env: {
          ...values,
          SEIFERT_TERRAFORM: this.config.terraform,
          SEIFERT_PROVIDER_MIRROR: this.config.providerMirror,
          PATH: "/usr/bin:/bin",
          HOME: work,
          TMPDIR: work,
        },
      };
    }
    const args = [
      "run",
      "--rm",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,exec,size=1g",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--init",
      ...this.config.addHosts.flatMap((host) => ["--add-host", host]),
      ...this.config.mounts.flatMap((path) => ["-v", `${path}:${path}`]),
      ...Object.keys(values).flatMap((name) => ["-e", name]),
      this.config.image,
    ];
    return {
      command: this.config.docker,
      args,
      env: {
        ...values,
        PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
      },
    };
  }

  async start(job: ExecutorJob): Promise<ExecutorHandle> {
    checkExecutorJob(job, this.config.maxTimeoutSec);
    const id = executorRunId(job);
    const existing = this.runs.get(id);
    if (existing) return existing.handle;
    const values = Object.fromEntries(
      runnerEnvironment(job).map(({ name, value }) => [name, value]),
    );
    const { command, args, env } = this.command(values);
    let child: ChildLike;
    try {
      child = this.spawn(command, args, { env });
    } catch (error) {
      throw new ExecutorError(
        "unavailable",
        `executor-local: could not start ${command}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const handle: ExecutorHandle = {
      executor: EXECUTOR_ID,
      id,
      jobId: job.jobId,
      phase: job.phase,
      startedAt: this.clock.now(),
    };
    const run: Run = { handle, child, stopping: false, timers: [] };
    this.runs.set(id, run);
    const forward = (stream: ChildLike["stdout"]) => {
      let pending = "";
      stream?.on("data", (chunk) => {
        pending += chunk.toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) this.bindings.output?.(job.jobId, line);
      });
    };
    forward(child.stdout);
    forward(child.stderr);
    child.on("exit", (code, signal) => {
      run.exitCode = code ?? (signal === "SIGKILL" ? 137 : 128);
      for (const timer of run.timers) clearTimeout(timer);
    });
    // The executor's own limit: the job's timeout plus the runner's exit grace.
    const limit = setTimeout(
      () => void this.stop(run, "the job's time is up"),
      job.timeoutMs + this.config.exitGraceMs,
    );
    limit.unref?.();
    run.timers.push(limit);
    return handle;
  }

  private stop(run: Run, reason: string): void {
    if (run.exitCode !== undefined || run.stopping) return;
    run.stopping = true;
    this.bindings.logger?.info("executor-local: stopping a run", {
      run: run.handle.id,
      reason,
    });
    run.child.kill("SIGTERM");
    const kill = setTimeout(() => {
      if (run.exitCode === undefined) run.child.kill("SIGKILL");
    }, this.config.killGraceMs);
    kill.unref?.();
    run.timers.push(kill);
  }

  private own(handle: ExecutorHandle): Run | undefined {
    const run = this.runs.get(handle.id);
    return run && run.handle.jobId === handle.jobId ? run : undefined;
  }

  async status(handle: ExecutorHandle): Promise<ExecutorStatus> {
    const run = this.own(handle);
    if (!run) return { state: "gone" };
    if (run.exitCode !== undefined)
      return { state: "stopped", exitCode: run.exitCode };
    return { state: run.stopping ? "stopping" : "running" };
  }

  async cancel(handle: ExecutorHandle, reason = "cancelled"): Promise<void> {
    const run = this.own(handle);
    if (run) this.stop(run, reason);
  }

  async find(run: ExecutorRun): Promise<ExecutorHandle | null> {
    if (!RECORD_ID.test(run.jobId))
      throw new ExecutorError("invalid", "jobId is not a record id");
    return this.runs.get(executorRunId(run))?.handle ?? null;
  }
}

export function create(config: Config, bindings: Bindings = {}): LocalExecutor {
  return new LocalExecutor(configSchema.parse(config), bindings);
}
