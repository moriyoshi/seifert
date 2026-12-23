import { chmod, cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type FingerprintKey,
  provisionerPolicySchema,
  webCryptoFingerprintKey,
} from "@moriyoshi/seifert-core";
import type {
  ArtifactPointer,
  PlanJob,
  RunnerContext,
  RunnerStack,
} from "../ports.js";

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

/** Copy a fixture stage (and extra files) into the fetched source directory. */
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

export const STACK: RunnerStack = {
  name: "fixture",
  path: ".",
  terraformVersion: "~> 1.15.0",
  region: "ap-northeast-1",
  provisioners: provisionerPolicySchema.parse({}),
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
    lock: true,
    lockTimeoutSec: 60,
    deadline: now + 10 * 60_000,
    graceMs: 2 * 60_000,
    obligations: [{ id: "platform", scope: "all" }],
    ...overrides,
  };
}
