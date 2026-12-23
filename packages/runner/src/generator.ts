import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
} from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  type GeneratorRecord,
  type GeneratorSpec,
  type TreeEntry,
  treeDigest,
} from "@moriyoshi/seifert-core";
import { generatorEnvironment } from "./environment.js";
import type { SecretFinding, SecretScanner } from "./redaction.js";
import { type SupervisedResult, supervise } from "./supervisor.js";

/**
 * Generator steps (ARCHITECTURE.md, "Sources"): a pinned tool turns the fetched source into the
 * Terraform root to plan, for example `errtraq infra generate` on an errtraq stack file.
 *
 * - The tool is baked into the runner image at a fixed version (`GeneratorInstall`); nothing is
 *   downloaded at job time, and a stack pinning another version is refused.
 * - It runs without a shell (an absolute executable and fixed arguments), under the deadline
 *   supervisor in its own process group, with an environment built from nothing (`PATH` its own
 *   directory, a scratch `HOME` and `TMPDIR`): no target credentials, no credentials endpoint
 *   (the runner starts it after the generator), no runner settings.
 * - Its output passes the secret scanner like Terraform's, and the generated root is digested
 *   (`treeDigest`) so an apply can check it regenerated the root it planned.
 */

/** A generator the image ships. */
export interface GeneratorInstall {
  version: string;
  /** An absolute executable, run directly (in the image: `/nodejs/bin/node`). */
  command: string;
  /** Fixed leading arguments (in the image: the tool's bundled entry point). */
  args?: readonly string[];
}
export type GeneratorInstalls = Readonly<Record<string, GeneratorInstall>>;

/** The arguments each tool takes, after the install's own. */
export function generatorArguments(
  spec: GeneratorSpec,
  outDir: string,
): string[] {
  switch (spec.tool) {
    case "errtraq":
      // `vendor` copies the HCL modules into the output, so the root is self-contained.
      return [
        "infra",
        "generate",
        "--stack",
        spec.stackFile,
        "--out",
        outDir,
        "--module-source",
        "vendor",
      ];
  }
}

export interface GeneratorLimits {
  maxEntries: number;
  maxTotalBytes: number;
}
const DEFAULT_LIMITS: GeneratorLimits = {
  maxEntries: 20_000,
  maxTotalBytes: 512 * 1024 * 1024,
};

export type GeneratorOutcome =
  | { ok: true; record: GeneratorRecord }
  | {
      ok: false;
      reason: "refused" | "failed" | "timed-out" | "cancelled" | "redacted";
      message: string;
    };

export interface GeneratorRun {
  spec: GeneratorSpec;
  installs: GeneratorInstalls | undefined;
  /** The generator's working directory: the stack's `path` inside the fetched source. */
  cwd: string;
  /** A fresh, empty directory for the generated root. */
  outDir: string;
  /** A fresh directory for `HOME` and `TMPDIR`. */
  scratchDir: string;
  scanner: SecretScanner;
  deadlines: { soft: number; hard: number };
  signal?: AbortSignal;
  now?: () => number;
  killGraceMs?: number;
  log?: (stream: "stdout" | "stderr", text: string) => void;
  limits?: Partial<GeneratorLimits>;
}

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep))
  );
}

/**
 * Digest a generated root, refusing what the runner would not extract from an archive: special
 * files, symlinks resolving outside the root, too many entries or bytes.
 */
export async function digestDirectory(
  root: string,
  limits: GeneratorLimits = DEFAULT_LIMITS,
): Promise<{ ok: true; digest: string } | { ok: false; message: string }> {
  const realRoot = await realpath(root);
  const entries: TreeEntry[] = [];
  let count = 0;
  let total = 0;
  const walk = async (at: string): Promise<string | undefined> => {
    for (const entry of await readdir(join(root, at), {
      withFileTypes: true,
    })) {
      const path = at ? posix.join(at, entry.name) : entry.name;
      if (++count > limits.maxEntries)
        return `the generated root has more than ${limits.maxEntries} entries`;
      const full = join(root, path);
      const info = await lstat(full);
      if (info.isDirectory()) {
        const problem = await walk(path);
        if (problem) return problem;
      } else if (info.isSymbolicLink()) {
        const target = await readlink(full);
        let resolved: string;
        try {
          resolved = await realpath(full);
        } catch {
          return `${path} is a dangling symlink`;
        }
        if (target.startsWith("/") || !within(resolved, realRoot))
          return `${path} is a symlink out of the generated root`;
        entries.push({ path, type: "symlink", target });
      } else if (info.isFile()) {
        total += info.size;
        if (total > limits.maxTotalBytes)
          return `the generated root exceeds ${limits.maxTotalBytes} bytes`;
        const handle = await open(
          full,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        const hash = createHash("sha256");
        try {
          for await (const chunk of handle.createReadStream())
            hash.update(chunk as Buffer);
        } finally {
          await handle.close().catch(() => {});
        }
        entries.push({
          path,
          type: "file",
          executable: (info.mode & 0o111) !== 0,
          sha256: hash.digest("hex"),
        });
      } else return `${path} is not a regular file, directory or symlink`;
    }
    return undefined;
  };
  const problem = await walk("");
  if (problem) return { ok: false, message: problem };
  return { ok: true, digest: await treeDigest(entries) };
}

export async function runGenerator(
  run: GeneratorRun,
): Promise<GeneratorOutcome> {
  const install =
    run.installs && Object.hasOwn(run.installs, run.spec.tool)
      ? run.installs[run.spec.tool]
      : undefined;
  if (!install)
    return {
      ok: false,
      reason: "refused",
      message: `the runner image does not ship ${run.spec.tool}`,
    };
  if (install.version !== run.spec.version)
    return {
      ok: false,
      reason: "refused",
      message: `the runner image ships ${run.spec.tool} ${install.version}, the stack pins ${run.spec.version}`,
    };
  if (!install.command.startsWith("/"))
    return {
      ok: false,
      reason: "refused",
      message: `${run.spec.tool}'s command must be an absolute path`,
    };
  const home = join(run.scratchDir, "home");
  const tmp = join(run.scratchDir, "tmp");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(tmp, { recursive: true, mode: 0o700 });
  await mkdir(run.outDir, { recursive: true, mode: 0o755 });
  const env = generatorEnvironment({
    command: install.command,
    home,
    tmpDir: tmp,
  });

  const decoders = {
    stdout: new StringDecoder("utf8"),
    stderr: new StringDecoder("utf8"),
  };
  const streams = {
    stdout: run.scanner.stream(),
    stderr: run.scanner.stream(),
  };
  let finding: SecretFinding | undefined;
  const emit = (stream: "stdout" | "stderr", text: string) => {
    if (text) run.log?.(stream, text);
  };
  const onChunk = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
    emit(stream, streams[stream].push(decoders[stream].write(chunk)));
    if (streams[stream].finding && !finding) {
      finding = streams[stream].finding;
      handle.interrupt("requested");
    }
  };
  const handle = supervise({
    command: install.command,
    args: [
      ...(install.args ?? []),
      ...generatorArguments(run.spec, run.outDir),
    ],
    cwd: run.cwd,
    env,
    softDeadline: run.deadlines.soft,
    hardDeadline: run.deadlines.hard,
    ...(run.killGraceMs === undefined ? {} : { killGraceMs: run.killGraceMs }),
    ...(run.signal ? { signal: run.signal } : {}),
    ...(run.now ? { now: run.now } : {}),
    onStdout: onChunk("stdout"),
    onStderr: onChunk("stderr"),
  });
  let supervised: SupervisedResult;
  try {
    supervised = await handle.result;
  } catch (error) {
    return {
      ok: false,
      reason: "failed",
      message: `${run.spec.tool} could not start (${(error as NodeJS.ErrnoException).code ?? "error"})`,
    };
  }
  for (const stream of ["stdout", "stderr"] as const) {
    emit(stream, streams[stream].push(decoders[stream].end()));
    emit(stream, streams[stream].end());
    finding ??= streams[stream].finding;
  }
  if (finding)
    return {
      ok: false,
      reason: "redacted",
      message: `${run.spec.tool}'s output matched the ${finding.pattern} pattern; the rest was withheld`,
    };
  if (supervised.timedOut)
    return {
      ok: false,
      reason: "timed-out",
      message: `${run.spec.tool} reached the deadline`,
    };
  if (supervised.cancelled)
    return {
      ok: false,
      reason: "cancelled",
      message: `${run.spec.tool} was cancelled`,
    };
  if (supervised.exitCode !== 0 || supervised.stop !== "none")
    return {
      ok: false,
      reason: "failed",
      message: `${run.spec.tool} exited with ${supervised.exitCode ?? supervised.signal}`,
    };
  const digest = await digestDirectory(run.outDir, {
    ...DEFAULT_LIMITS,
    ...run.limits,
  });
  if (!digest.ok)
    return { ok: false, reason: "refused", message: digest.message };
  return {
    ok: true,
    record: {
      tool: run.spec.tool,
      version: install.version,
      digest: digest.digest,
    },
  };
}
