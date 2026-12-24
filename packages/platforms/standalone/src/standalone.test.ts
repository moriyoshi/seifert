import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { fsBlob } from "@moriyoshi/seifert-blob-fs/deployment";
import {
  type DeploymentConfig,
  env,
  validateDeployment,
} from "@moriyoshi/seifert-core";
import { localExecutor } from "@moriyoshi/seifert-executor-local/deployment";
import { inProcessOrchestrator } from "@moriyoshi/seifert-orchestrator-inprocess/deployment";
import { s3Source } from "@moriyoshi/seifert-source-s3/deployment";
import { create as openStore } from "@moriyoshi/seifert-store-sqlite";
import { sqliteStore } from "@moriyoshi/seifert-store-sqlite/deployment";
import { reportingRunner, ScriptedExecutor } from "@moriyoshi/seifert-testing";
import { localVault } from "@moriyoshi/seifert-vault-local/deployment";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  localArchiveSource,
  localEventsNotifier,
  type Standalone,
  standalonePlatform,
  startStandalone,
} from "./index.js";

/**
 * The standalone platform end to end: a plan submitted through the HTTP API with a test JWS, the
 * in-process workflow taking the lease, a runner, the plan armed (`approval: none`), its apply, and
 * both jobs SUCCEEDED with the lease released. A second stack needs one human approval: its plan
 * waits in `AWAITING_APPROVAL`, the requester's own approval is refused (separation of duties),
 * another principal's arms it and the apply succeeds. The daemon-free variant scripts the runner; the
 * opt-in one (`SEIFERT_TEST_E2E=1`, needs terraform) runs the real runner as a child process
 * against a `terraform_data` stack pulled from the archive server through `source-s3`, with its
 * state in the platform's http backend.
 */
// biome-ignore lint/suspicious/noExplicitAny: the API's JSON answers, read loosely by the test.
type Answer = Record<string, any>;
const ISS = "https://issuer.seifert.test";
const BUCKET = "local-stacks";
const TERRAFORM =
  process.env.SEIFERT_TEST_TERRAFORM_BIN ??
  [
    "/opt/homebrew/bin/terraform",
    "/usr/local/bin/terraform",
    "/usr/bin/terraform",
  ].find((path) => existsSync(path));
const E2E = process.env.SEIFERT_TEST_E2E === "1" && TERRAFORM !== undefined;

let key: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };
const scratch: string[] = [];
beforeAll(async () => {
  key = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  jwk = { ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: "k1" };
  delete jwk.key_ops;
  delete jwk.ext;
});
afterAll(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
});

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
async function token(claims: Record<string, unknown> = {}): Promise<string> {
  const enc = (v: unknown) =>
    b64url(new TextEncoder().encode(JSON.stringify(v)));
  const now = Math.floor(Date.now() / 1000);
  const input = `${enc({ alg: "ES256", kid: "k1", typ: "JWT" })}.${enc({
    iss: ISS,
    aud: "seifert-local",
    sub: "dev",
    repository_id: "1",
    iat: now - 5,
    exp: now + 600,
    ...claims,
  })}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key.privateKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

function deploymentOf(
  state: string,
  runner?: { bundle: string; mirror: string },
): DeploymentConfig {
  return {
    name: "standalone-test",
    platform: standalonePlatform({
      roles: ["api", "steps", "runner"],
      split: [],
      stateDirectory: state,
      port: 0,
    }),
    store: sqliteStore({ path: join(state, "store.sqlite") }),
    orchestrator: inProcessOrchestrator({
      leasePollMs: 20,
      runPollMs: 50,
      stopWaitMs: 50,
    }),
    executors: {
      local: localExecutor({
        mode: "process",
        runner: runner?.bundle ?? "/nonexistent/runner.mjs",
        terraform: TERRAFORM ?? "/usr/bin/terraform",
        providerMirror: runner?.mirror ?? "/nonexistent/providers",
        maxTimeoutSec: 600,
      }),
    },
    sources: {
      archives: localArchiveSource({
        locations: [{ bucket: BUCKET, prefix: "stacks/" }],
      }),
    },
    blob: fsBlob({ root: join(state, "blob") }),
    vault: localVault({ secret: env("SEIFERT_TEST_VAULT_KEY") }),
    notifier: localEventsNotifier(),
    issuers: [
      {
        preset: "github-actions",
        issuer: ISS,
        audience: "seifert-local",
        algorithms: ["ES256"],
        jwks: { keys: [jwk as unknown as Record<string, unknown>] },
        // A test token says it is a person's with `actor_type: human`; every other token is a
        // workload's (explicit `actors` replace the preset's default).
        actors: [
          { claim: "actor_type", value: "human", actor: "human" },
          { claim: "iss", value: ISS, actor: "workload" },
        ],
        grants: [
          {
            claim: "repository_id",
            value: "1",
            stacks: ["demo", "gated"],
            scopes: ["plan:create", "apply:create", "job:cancel"],
          },
          {
            claim: "repository_id",
            value: "1",
            stacks: ["gated"],
            scopes: ["plan:approve"],
          },
          {
            claim: "repository_id",
            value: "2",
            stacks: ["gated"],
            scopes: ["plan:approve", "apply:create"],
          },
        ],
      },
    ],
  };
}

const registry = {
  demo: {
    source: {
      type: "archives",
      bucket: BUCKET,
      key: "stacks/demo/stack.tar.gz",
      path: ".",
    },
    terraform: { version: ">= 1.15.0" },
    executor: "local",
    maxTimeout: "10m",
    queueTimeout: "5m",
    target: {
      accountId: "000000000000",
      region: "us-east-1",
      roleArn: "arn:aws:iam::000000000000:role/seifert/standalone-test/target",
    },
    planAccess: {
      roleArn: "arn:aws:iam::000000000000:role/seifert/standalone-test/plan",
    },
    variables: { message: { type: "string", maxLength: 64 } },
    approval: "none",
  },
  gated: {
    source: {
      type: "archives",
      bucket: BUCKET,
      key: "stacks/gated/stack.tar.gz",
      path: ".",
    },
    terraform: { version: ">= 1.15.0" },
    executor: "local",
    maxTimeout: "10m",
    queueTimeout: "5m",
    target: {
      accountId: "000000000000",
      region: "us-east-1",
      roleArn: "arn:aws:iam::000000000000:role/seifert/standalone-test/target",
    },
    planAccess: {
      roleArn: "arn:aws:iam::000000000000:role/seifert/standalone-test/plan",
    },
    variables: { message: { type: "string", maxLength: 64 } },
    approval: {
      timeout: "1h",
      stages: [
        {
          name: "owners",
          obligations: [{ id: "owners", scope: "all", require: { human: 1 } }],
        },
      ],
    },
  },
};

/** A ustar archive of regular files (no directories needed: the extractor creates them). */
function tarGz(files: Record<string, string>): Uint8Array {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text, "utf8");
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

async function putStack(
  standalone: Standalone,
  message = "hello",
  stack = "demo",
) {
  const address = `${standalone.servicesUrl}/_state/${stack}`;
  const directory = join(standalone.archives, BUCKET, `stacks/${stack}`);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "stack.tar.gz"),
    tarGz({
      "main.tf": `terraform {
  backend "http" {
    address        = "${address}"
    lock_address   = "${address}"
    unlock_address = "${address}"
  }
}
variable "message" {
  type    = string
  default = "${message}"
}
resource "terraform_data" "demo" {
  input = var.message
}
output "message" {
  value = terraform_data.demo.output
}
`,
      ".terraform.lock.hcl":
        "# No providers to lock: terraform_data is built in.\n",
    }),
  );
}

async function call(
  standalone: Standalone,
  method: string,
  path: string,
  body?: unknown,
  claims: Record<string, unknown> = {},
): Promise<{ status: number; body: Answer }> {
  const response = await fetch(`${standalone.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await token(claims)}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: response.status,
    body: (await response.json()) as Answer,
  };
}

async function until(
  standalone: Standalone,
  jobId: string,
  statuses: string[],
  timeoutMs: number,
) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const detail = await call(standalone, "GET", `/v1/jobs/${jobId}`);
    if (statuses.includes(detail.body.job?.status)) return detail.body;
    if (Date.now() > end)
      throw new Error(`job ${jobId} is stuck: ${JSON.stringify(detail.body)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function planAndApply(standalone: Standalone, timeoutMs: number) {
  const submitted = await call(standalone, "POST", "/v1/stacks/demo/jobs", {
    kind: "plan",
    variables: { message: "from the API" },
  });
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
  const plan = await until(
    standalone,
    submitted.body.job.id,
    ["ARMED", "FAILED", "PRECONDITION_FAILED", "TIMED_OUT"],
    timeoutMs,
  );
  expect(plan.job.status, JSON.stringify(plan)).toBe("ARMED");
  const apply = await call(standalone, "POST", "/v1/stacks/demo/jobs", {
    kind: "apply",
    planId: plan.job.planId,
  });
  expect(apply.status, JSON.stringify(apply.body)).toBe(201);
  const applied = await until(
    standalone,
    apply.body.job.id,
    ["SUCCEEDED", "FAILED", "PRECONDITION_FAILED", "TIMED_OUT"],
    timeoutMs,
  );
  expect(applied.job.status, JSON.stringify(applied)).toBe("SUCCEEDED");
  const planned = await call(
    standalone,
    "GET",
    `/v1/jobs/${submitted.body.job.id}`,
  );
  expect(planned.body.job.status).toBe("SUCCEEDED");
  const queue = await call(standalone, "GET", "/v1/stacks/demo/queue");
  expect(queue.body.lease?.holder).toBeUndefined();
  expect(queue.body.queue).toEqual([]);
  return { plan, applied };
}

const REQUESTER = { repository_id: "1", actor_type: "human" };
const APPROVER = { repository_id: "2", actor_type: "human" };

/** The gated stack: the plan waits for one human approval that is not the requester's. */
async function planApproveApply(standalone: Standalone, timeoutMs: number) {
  const submitted = await call(
    standalone,
    "POST",
    "/v1/stacks/gated/jobs",
    { kind: "plan", variables: { message: "approved" } },
    REQUESTER,
  );
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
  const jobId = submitted.body.job.id;
  const end = Date.now() + timeoutMs;
  let waiting: Answer;
  for (;;) {
    waiting = (
      await call(standalone, "GET", `/v1/jobs/${jobId}`, undefined, REQUESTER)
    ).body;
    if (waiting.job?.gate?.stages?.owners !== undefined) break;
    if (
      ["FAILED", "PRECONDITION_FAILED", "TIMED_OUT"].includes(
        waiting.job?.status,
      ) ||
      Date.now() > end
    )
      throw new Error(
        `job ${jobId} did not reach the gate: ${JSON.stringify(waiting)}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(waiting.job.status).toBe("AWAITING_APPROVAL");
  const planId = waiting.job.planId;
  const shown = await call(
    standalone,
    "GET",
    `/v1/plans/${planId}/approval`,
    undefined,
    REQUESTER,
  );
  expect(shown.status, JSON.stringify(shown.body)).toBe(200);
  expect(shown.body.evaluation.state).toBe("pending");
  const decision = {
    decision: "approve",
    obligations: ["owners"],
    planSha256: shown.body.plan.sha256,
    fingerprints: {
      owners: shown.body.plan.obligationFingerprints.owners ?? null,
    },
  };
  const own = await call(
    standalone,
    "POST",
    `/v1/plans/${planId}/decisions`,
    decision,
    REQUESTER,
  );
  expect(own.status, JSON.stringify(own.body)).toBe(403);
  expect(own.body.error.issues[0].message).toMatch(/separation of duties/);
  // Still waiting: nothing counted.
  expect(
    (await call(standalone, "GET", `/v1/jobs/${jobId}`, undefined, REQUESTER))
      .body.job.status,
  ).toBe("AWAITING_APPROVAL");
  const approved = await call(
    standalone,
    "POST",
    `/v1/plans/${planId}/decisions`,
    decision,
    APPROVER,
  );
  expect(approved.status, JSON.stringify(approved.body)).toBe(201);
  expect(approved.body.evaluation.state).toBe("met");
  const plan = await until(
    standalone,
    jobId,
    ["ARMED", "FAILED", "APPROVAL_EXPIRED"],
    timeoutMs,
  );
  expect(plan.job.status, JSON.stringify(plan)).toBe("ARMED");
  const apply = await call(
    standalone,
    "POST",
    "/v1/stacks/gated/jobs",
    { kind: "apply", planId },
    APPROVER,
  );
  expect(apply.status, JSON.stringify(apply.body)).toBe(201);
  const applied = await until(
    standalone,
    apply.body.job.id,
    ["SUCCEEDED", "FAILED", "PRECONDITION_FAILED", "TIMED_OUT"],
    timeoutMs,
  );
  expect(applied.job.status, JSON.stringify(applied)).toBe("SUCCEEDED");
  return { plan, applied };
}

async function stateDirectory() {
  const dir = await mkdtemp(join(tmpdir(), "seifert-standalone-"));
  scratch.push(dir);
  return dir;
}
const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
  "base64",
);

describe("the standalone platform", () => {
  it("validates its deployment and refuses what it cannot run, naming the setting", async () => {
    const state = await stateDirectory();
    expect(validateDeployment(deploymentOf(state))).toEqual([]);
    const v = deploymentOf(state);
    v.sources = {
      archives: s3Source({
        locations: [{ bucket: BUCKET, prefix: "stacks/" }],
      }),
    };
    // source-s3 needs AWS credentials, which the standalone platform does not provide.
    expect(validateDeployment(v).map((issue) => issue.path)).toContain(
      "source-archives.manifest.requires",
    );
  });

  it("plans and applies through the HTTP API with a scripted runner (daemon-free)", async () => {
    const state = await stateDirectory();
    const journals = openStore({ path: join(state, "store.sqlite") });
    const executor = new ScriptedExecutor(
      (jobId) => journals.runnerJournal(jobId),
      reportingRunner(),
    );
    const standalone = await startStandalone({
      deployment: deploymentOf(state),
      registry,
      terraformVersion: "1.15.8",
      environment: { SEIFERT_TEST_VAULT_KEY: KEY },
      executors: { local: executor },
    });
    try {
      await putStack(standalone);
      const { applied } = await planAndApply(standalone, 10_000);
      expect(applied.runner.reports.apply?.status).toBe("SUCCEEDED");
      expect(executor.runs.size).toBe(2);
      // The source was pinned through the archive server: a version, not a key alone.
      expect(applied.job.source?.versionId).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await standalone.close();
    }
  });

  it("waits for an approval that is not the requester's, then applies (daemon-free)", async () => {
    const state = await stateDirectory();
    const journals = openStore({ path: join(state, "store.sqlite") });
    const executor = new ScriptedExecutor(
      (jobId) => journals.runnerJournal(jobId),
      reportingRunner(),
    );
    const standalone = await startStandalone({
      deployment: deploymentOf(state),
      registry,
      terraformVersion: "1.15.8",
      environment: { SEIFERT_TEST_VAULT_KEY: KEY },
      executors: { local: executor },
    });
    try {
      await putStack(standalone, "approved", "gated");
      const { applied } = await planApproveApply(standalone, 10_000);
      expect(applied.runner.reports.apply?.status).toBe("SUCCEEDED");
      // The workflow announced the gate's events (at least once, deduplicated by id).
      const events = (await readFile(join(state, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; jobId: string });
      const gated = events.filter((e) => e.jobId !== applied.job.id);
      expect(gated.map((e) => e.type)).toEqual(
        expect.arrayContaining([
          "stage.opened",
          "decision.recorded",
          "gate.approved",
        ]),
      );
      expect(events.map((e) => e.type)).toContain("job.finished");
    } finally {
      await standalone.close();
    }
  });

  it.skipIf(!E2E)(
    "plans and applies a terraform_data stack with the real runner (SEIFERT_TEST_E2E=1)",
    async () => {
      const state = await stateDirectory();
      const bundle = join(state, "runner.mjs");
      const mirror = join(state, "providers");
      await mkdir(mirror, { recursive: true });
      const { build } = await import("esbuild");
      await build({
        entryPoints: [join(import.meta.dirname, "../../../runner/src/main.ts")],
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        conditions: ["development"],
        outfile: bundle,
        logLevel: "error",
      });
      const lines: string[] = [];
      const standalone = await startStandalone({
        deployment: deploymentOf(state, { bundle, mirror }),
        registry,
        terraformVersion: execFileSync(
          TERRAFORM as string,
          ["version", "-json"],
          {
            encoding: "utf8",
          },
        ).match(/"terraform_version":\s*"([^"]+)"/)?.[1] as string,
        environment: { SEIFERT_TEST_VAULT_KEY: KEY },
        output: (jobId, line) => lines.push(`${jobId}: ${line}`),
      });
      try {
        await putStack(standalone);
        const { plan, applied } = await planAndApply(standalone, 120_000).catch(
          (error) => {
            throw new Error(`${error.message}\n${lines.join("\n")}`);
          },
        );
        expect(plan.runner.reports.plan?.status).toBe("PLANNED");
        expect(
          plan.runner.artifacts.map((a: { name: string }) => a.name),
        ).toEqual(expect.arrayContaining(["plan.bin", "plan.json"]));
        expect(applied.runner.reports.apply?.status).toBe("SUCCEEDED");
        // The state is in the platform's http backend.
        const tfstate = await fetch(`${standalone.servicesUrl}/_state/demo`);
        expect(tfstate.status).toBe(200);
        const parsed = (await tfstate.json()) as {
          outputs: { message: { value: string } };
        };
        expect(parsed.outputs.message.value).toBe("from the API");
        // The gated stack: one human approval, never the requester's.
        await putStack(standalone, "approved", "gated");
        const gated = await planApproveApply(standalone, 120_000).catch(
          (error) => {
            throw new Error(`${error.message}\n${lines.join("\n")}`);
          },
        );
        expect(gated.plan.runner.reports.plan?.status).toBe("PLANNED");
        const gatedState = await fetch(
          `${standalone.servicesUrl}/_state/gated`,
        );
        expect(
          (
            (await gatedState.json()) as {
              outputs: { message: { value: string } };
            }
          ).outputs.message.value,
        ).toBe("approved");
      } finally {
        await standalone.close();
      }
    },
    180_000,
  );
});
