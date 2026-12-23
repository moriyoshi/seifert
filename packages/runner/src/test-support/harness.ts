import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type FingerprintKey,
  type PinnedGithubSource,
  parseStackSource,
  provisionerPolicySchema,
  type StackSource,
  webCryptoFingerprintKey,
} from "@moriyoshi/seifert-core";
import type {
  ArtifactPointer,
  PlanJob,
  RunnerContext,
  RunnerSourceAccess,
  RunnerStack,
} from "../ports.js";
import { streamOf, type TarEntry, tarGz } from "./tar.js";

/** Test harness for the runner: scratch directories, a fake `terraform`, in-memory artifacts. */

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
export const FIXTURES = join(REPO, "packages/core/src/fixtures");

/** Test scratch space lives under the repository's git-ignored `.agents-workspace/tmp`. */
export async function scratchDir(prefix: string): Promise<string> {
  const root =
    process.env.SEIFERT_TEST_TMP ?? join(REPO, ".agents-workspace/tmp");
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, `${prefix}-`));
}

/** An executable `terraform` (no shell involved) that runs `fake-terraform.mjs`. */
export async function fakeTerraform(dir: string): Promise<string> {
  const fake = fileURLToPath(new URL("./fake-terraform.mjs", import.meta.url));
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true });
  const path = join(bin, "terraform");
  await writeFile(
    path,
    `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(fake).href)});\n`,
  );
  await chmod(path, 0o755);
  return path;
}

/** An executable fake generator (no shell involved) that runs `fake-generator.mjs`. */
export async function fakeGenerator(dir: string): Promise<string> {
  const fake = fileURLToPath(new URL("./fake-generator.mjs", import.meta.url));
  const bin = join(dir, "generator-bin");
  await mkdir(bin, { recursive: true });
  const path = join(bin, "errtraq");
  await writeFile(
    path,
    `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(fake).href)});\n`,
  );
  await chmod(path, 0o755);
  return path;
}

export async function fingerprintKey(): Promise<FingerprintKey> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("test fingerprint key, 32 bytes!!"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return webCryptoFingerprintKey(key);
}

export const LOCK_FILE =
  '# This file is maintained automatically by "terraform init".\n# Manual edits may be lost in future updates.\n';

export interface Stored {
  name: string;
  body: Uint8Array;
  contentType: string;
}

export function memoryArtifacts(): {
  sink: RunnerContext["artifacts"];
  stored: Stored[];
} {
  const stored: Stored[] = [];
  return {
    stored,
    sink: {
      async put(name, body, contentType): Promise<ArtifactPointer> {
        stored.push({ name, body, contentType });
        const digest = Buffer.from(
          await crypto.subtle.digest("SHA-256", body as BufferSource),
        ).toString("hex");
        return {
          name,
          sha256: digest,
          size: body.length,
          location: `memory://${name}`,
        };
      },
    },
  };
}

/** Pack a directory as GitHub does: everything under one top-level directory. */
export async function packDirectory(
  root: string,
  top = "org-infra-0123456",
): Promise<Uint8Array> {
  const entries: TarEntry[] = [{ name: `${top}/`, type: "5", mode: 0o755 }];
  const walk = async (at: string) => {
    for (const entry of await readdir(join(root, at), {
      withFileTypes: true,
    })) {
      const path = at ? `${at}/${entry.name}` : entry.name;
      const full = join(root, path);
      if (entry.isDirectory()) {
        entries.push({ name: `${top}/${path}/`, type: "5", mode: 0o755 });
        await walk(path);
      } else if (entry.isSymbolicLink())
        entries.push({
          name: `${top}/${path}`,
          type: "2",
          linkname: await readlink(full),
        });
      else
        entries.push({
          name: `${top}/${path}`,
          body: await readFile(full),
          mode: (await stat(full)).mode & 0o777,
        });
    }
  };
  await walk("");
  return tarGz(entries);
}

/**
 * A source whose archive is made from a directory `populate` fills, the way a `Source.fetch`
 * would return it. `fetches()` counts the fetches.
 */
export function sourceFrom(
  populate: (dir: string) => Promise<void>,
  token?: string,
): RunnerSourceAccess & { fetches(): number } {
  let fetches = 0;
  return {
    ...(token ? { token } : {}),
    fetches: () => fetches,
    fetch: async () => {
      fetches++;
      const dir = await scratchDir("source");
      try {
        await populate(dir);
        return {
          format: "tar.gz",
          stripTopLevel: true,
          body: streamOf(await packDirectory(dir)),
        };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** Copy a fixture stage (and extra files) into the source directory. */
export function fixtureSource(
  stage: string,
  extra: Record<string, string>,
): (dir: string) => Promise<void> {
  return async (dir) => {
    await cp(join(FIXTURES, "terraform", stage), dir, { recursive: true });
    for (const [name, text] of Object.entries(extra))
      await writeFile(join(dir, name), text);
  };
}

function stackSource(raw: Record<string, unknown>): StackSource {
  const parsed = parseStackSource(raw, "source");
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.source;
}

export const STACK_SOURCE = stackSource({
  type: "github",
  repoId: 42,
  repo: "org/infra",
  path: ".",
});

export const STACK: RunnerStack = {
  name: "fixture",
  source: STACK_SOURCE,
  terraformVersion: "~> 1.15.0",
  region: "ap-northeast-1",
  provisioners: provisionerPolicySchema.parse({}),
};

export const PINNED: PinnedGithubSource = {
  kind: "github",
  type: "github",
  repoId: 42,
  repo: "org/infra",
  ref: "refs/heads/main",
  sha: "0123456789abcdef0123456789abcdef01234567",
  path: ".",
  scope: ".",
};

export function planJob(
  overrides: Partial<PlanJob> = {},
  now = Date.now(),
): PlanJob {
  return {
    kind: "plan",
    jobId: "job1",
    planId: "plan1",
    stack: STACK,
    source: PINNED,
    lock: true,
    lockTimeoutSec: 60,
    deadline: now + 10 * 60_000,
    graceMs: 2 * 60_000,
    obligations: [{ id: "platform", scope: "all" }],
    ...overrides,
  };
}
