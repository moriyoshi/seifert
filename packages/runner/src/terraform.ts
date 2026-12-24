import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  type TerraformCredentials,
  terraformEnvironment,
} from "./environment.js";
import type { SecretFinding, SecretScanner } from "./redaction.js";
import { type SupervisedResult, supervise } from "./supervisor.js";

/**
 * The Terraform driver (ARCHITECTURE.md, "Runner" and "Preconditions and safety checks"). Every
 * command runs under the deadline supervisor with `-input=false` and `-no-color`, in an
 * environment built by `terraformEnvironment`, with a CLI configuration the runner writes:
 * providers come only from the image's filesystem mirror (`direct` installation is not listed, so
 * it is disabled), there is no plugin cache, and checkpoint calls are off. `TF_LOG` is never set.
 * Output passes through the secret scanner before it is logged; a finding stops the command
 * gracefully and is reported.
 */

export interface TerraformSetup {
  terraform: string;
  /** The root module directory. */
  workDir: string;
  /** A fresh directory the runner owns for this job. */
  scratchDir: string;
  providerMirror: string;
  inheritedEnv: Readonly<Record<string, string | undefined>>;
  passThrough?: readonly string[];
  credentials: TerraformCredentials;
  region?: string;
  scanner: SecretScanner;
  /** Job-wide deadlines, epoch milliseconds. */
  deadlines: { soft: number; hard: number };
  signal?: AbortSignal;
  now?: () => number;
  killGraceMs?: number;
  /** A cancellation's grace before the hard stop (60 s by default; keep it below about 100 s). */
  cancelGraceMs?: number;
  /** Receives scanned output only. */
  log?: (line: {
    command: string;
    stream: "stdout" | "stderr";
    text: string;
  }) => void;
}

export interface CommandResult {
  command: string;
  args: string[];
  ok: boolean;
  supervised: SupervisedResult;
  /** Scanned stdout, kept only when the caller asked for it (`show -json`). */
  stdout?: string;
  redaction?: SecretFinding;
  /** The state lock ID, when Terraform printed one. */
  lockId?: string;
  /** Terraform may have exited holding the state lock. */
  lockMayBeHeld: boolean;
}

export interface TerraformVersion {
  terraformVersion: string;
  providerSelections: Map<string, string>;
}

/** HCL string literal for a path the runner controls; refuses anything that would need escaping. */
function hclPath(path: string): string {
  if (!/^\/[A-Za-z0-9._/-]*$/.test(path))
    throw new Error(
      `refusing an unusual path in the CLI configuration: ${path}`,
    );
  return `"${path}"`;
}

/** The CLI configuration: the filesystem mirror only, no plugin cache, no checkpoint. */
export function cliConfiguration(providerMirror: string): string {
  return [
    "# Written by the Seifert runner. Providers come only from the image's mirror.",
    "disable_checkpoint = true",
    "provider_installation {",
    "  filesystem_mirror {",
    `    path = ${hclPath(providerMirror)}`,
    "  }",
    "}",
    "",
  ].join("\n");
}

const LOCK_ID = /Lock Info:\s+ID:\s+(\S+)/;
const LOCK_RELEASE_FAILED = /Error releasing the state lock/;
const MAX_LOG = 8 * 1024 * 1024;

export class TerraformDriver {
  readonly dataDir: string;
  private readonly env: Record<string, string>;

  private constructor(
    private readonly setup: TerraformSetup,
    paths: { home: string; tmp: string; data: string; cliConfig: string },
  ) {
    this.dataDir = paths.data;
    this.env = terraformEnvironment({
      inherited: setup.inheritedEnv,
      ...(setup.passThrough ? { passThrough: setup.passThrough } : {}),
      terraform: setup.terraform,
      home: paths.home,
      tmpDir: paths.tmp,
      dataDir: paths.data,
      cliConfigFile: paths.cliConfig,
      credentials: setup.credentials,
      ...(setup.region ? { region: setup.region } : {}),
    });
  }

  /** Create the scratch layout and the CLI configuration. */
  static async prepare(setup: TerraformSetup): Promise<TerraformDriver> {
    const paths = {
      home: join(setup.scratchDir, "home"),
      // Short (see `prepare` in job.ts): go-plugin's sockets live here.
      tmp: join(setup.scratchDir, "t"),
      data: join(setup.scratchDir, "tfdata"),
      cliConfig: join(setup.scratchDir, "terraform.rc"),
    };
    for (const dir of [paths.home, paths.tmp, paths.data])
      await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.cliConfig, cliConfiguration(setup.providerMirror), {
      mode: 0o600,
    });
    return new TerraformDriver(setup, paths);
  }

  /** The environment Terraform runs with (for tests and diagnostics; it holds the endpoint token). */
  get environment(): Readonly<Record<string, string>> {
    return this.env;
  }

  async run(
    args: string[],
    options: { capture?: boolean; takesLock?: boolean } = {},
  ): Promise<CommandResult> {
    const command = args[0] ?? "";
    const decoders = {
      stdout: new StringDecoder("utf8"),
      stderr: new StringDecoder("utf8"),
    };
    const streams = {
      stdout: this.setup.scanner.stream(),
      stderr: this.setup.scanner.stream(),
    };
    let captured = "";
    let logged = 0;
    let finding: SecretFinding | undefined;
    let tail = "";
    const emit = (stream: "stdout" | "stderr", text: string) => {
      if (!text) return;
      tail = (tail + text).slice(-4096);
      if (options.capture && stream === "stdout") {
        captured += text;
        return;
      }
      if (logged < MAX_LOG) {
        logged += text.length;
        this.setup.log?.({
          command,
          stream,
          text: logged > MAX_LOG ? `${text}\n[log truncated]\n` : text,
        });
      }
    };
    const onChunk = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      emit(stream, streams[stream].push(decoders[stream].write(chunk)));
      const found = streams[stream].finding;
      if (found && !finding) {
        finding = found;
        handle.interrupt("requested");
      }
    };
    const handle = supervise({
      command: this.setup.terraform,
      args,
      cwd: this.setup.workDir,
      env: this.env,
      softDeadline: this.setup.deadlines.soft,
      hardDeadline: this.setup.deadlines.hard,
      ...(this.setup.killGraceMs === undefined
        ? {}
        : { killGraceMs: this.setup.killGraceMs }),
      ...(this.setup.cancelGraceMs === undefined
        ? {}
        : { cancelGraceMs: this.setup.cancelGraceMs }),
      ...(this.setup.signal ? { signal: this.setup.signal } : {}),
      ...(this.setup.now ? { now: this.setup.now } : {}),
      onStdout: onChunk("stdout"),
      onStderr: onChunk("stderr"),
    });
    const supervised = await handle.result;
    for (const stream of ["stdout", "stderr"] as const) {
      emit(stream, streams[stream].push(decoders[stream].end()));
      emit(stream, streams[stream].end());
      finding ??= streams[stream].finding;
    }
    const lockId = LOCK_ID.exec(tail)?.[1];
    return {
      command,
      args,
      ok: supervised.exitCode === 0 && supervised.stop === "none" && !finding,
      supervised,
      ...(options.capture ? { stdout: captured } : {}),
      ...(finding ? { redaction: finding } : {}),
      ...(lockId ? { lockId } : {}),
      lockMayBeHeld:
        Boolean(options.takesLock) &&
        (supervised.abrupt || LOCK_RELEASE_FAILED.test(tail)),
    };
  }

  /** `terraform version -json`; after `init` it lists the selected providers. */
  async version(): Promise<{
    result: CommandResult;
    version?: TerraformVersion;
  }> {
    const result = await this.run(["version", "-json"], { capture: true });
    if (!result.ok || result.stdout === undefined) return { result };
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      return { result: { ...result, ok: false } };
    }
    const record = parsed as {
      terraform_version?: unknown;
      provider_selections?: unknown;
    };
    if (typeof record.terraform_version !== "string")
      return { result: { ...result, ok: false } };
    const selections = new Map<string, string>();
    const raw = record.provider_selections;
    if (
      raw !== undefined &&
      (raw === null || typeof raw !== "object" || Array.isArray(raw))
    )
      return { result: { ...result, ok: false } };
    for (const [source, version] of Object.entries(raw ?? {})) {
      if (typeof version !== "string")
        return { result: { ...result, ok: false } };
      selections.set(source, version);
    }
    return {
      result,
      version: {
        terraformVersion: record.terraform_version,
        providerSelections: selections,
      },
    };
  }

  init(): Promise<CommandResult> {
    return this.run([
      "init",
      "-input=false",
      "-no-color",
      "-lockfile=readonly",
    ]);
  }

  plan(options: {
    out: string;
    lock: boolean;
    lockTimeoutSec: number;
    targets?: readonly string[];
    varFile?: string;
  }): Promise<CommandResult> {
    return this.run(
      [
        "plan",
        "-input=false",
        "-no-color",
        `-out=${options.out}`,
        ...(options.lock
          ? [`-lock-timeout=${options.lockTimeoutSec}s`]
          : ["-lock=false"]),
        ...(options.varFile ? [`-var-file=${options.varFile}`] : []),
        ...(options.targets ?? []).map((target) => `-target=${target}`),
      ],
      { takesLock: options.lock },
    );
  }

  show(planFile: string): Promise<CommandResult> {
    return this.run(["show", "-json", "-no-color", planFile], {
      capture: true,
    });
  }

  apply(options: {
    planFile: string;
    lockTimeoutSec: number;
  }): Promise<CommandResult> {
    return this.run(
      [
        "apply",
        "-input=false",
        "-no-color",
        `-lock-timeout=${options.lockTimeoutSec}s`,
        options.planFile,
      ],
      { takesLock: true },
    );
  }

  /**
   * `terraform force-unlock -force <id>` (the `unlock` job). The ID is what Terraform printed as
   * `Lock Info` or what the backend holds; it is refused unless it looks like a lock ID.
   */
  forceUnlock(lockId: string): Promise<CommandResult> {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(lockId))
      throw new Error("refusing a malformed lock ID");
    return this.run(["force-unlock", "-force", "-no-color", lockId]);
  }

  /** The backend `init` recorded (`<data dir>/terraform.tfstate`): its type and configuration. */
  async backend(): Promise<
    { type: string; config: Record<string, unknown> } | undefined
  > {
    let text: string;
    try {
      text = await readFile(join(this.dataDir, "terraform.tfstate"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const backend = (
      JSON.parse(text) as { backend?: { type?: unknown; config?: unknown } }
    ).backend;
    if (typeof backend?.type !== "string") return undefined;
    const config =
      backend.config !== null &&
      typeof backend.config === "object" &&
      !Array.isArray(backend.config)
        ? (backend.config as Record<string, unknown>)
        : {};
    return { type: backend.type, config };
  }

  /** The backend `init` configured (`<data dir>/terraform.tfstate`), or `undefined` for local state. */
  async backendType(): Promise<string | undefined> {
    let text: string;
    try {
      text = await readFile(join(this.dataDir, "terraform.tfstate"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const type = (JSON.parse(text) as { backend?: { type?: unknown } }).backend
      ?.type;
    return typeof type === "string" && type !== "local" ? type : undefined;
  }
}
