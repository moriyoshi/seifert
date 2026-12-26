import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { create as auditS3 } from "@moriyoshi/seifert-audit-s3";
import { assumeRole } from "@moriyoshi/seifert-aws-signing";
import { create as s3Blob } from "@moriyoshi/seifert-blob-s3";
import {
  AuditExporter,
  type Executor,
  JobWorkflow,
  type Orchestrator,
  parseAuthSettings,
  randomIds,
  Scheduler,
  type StackEntryInput,
  type Store,
  systemClock,
} from "@moriyoshi/seifert-core";
import { create as localExecutor } from "@moriyoshi/seifert-executor-local";
import { createApiApp, createAuthenticator } from "@moriyoshi/seifert-http";
import { create as inProcessOrchestrator } from "@moriyoshi/seifert-orchestrator-inprocess";
import { create as s3Source } from "@moriyoshi/seifert-source-s3";
import { create as dynamoStore } from "@moriyoshi/seifert-store-dynamodb";
import {
  createBucket,
  createKmsKey,
  createTable,
  getObject,
  putObject,
  registryOf,
  reportingRunner,
  ScriptedExecutor,
  stackEntry,
  uniqueName,
  WINTERBAUME_REGION,
  winterbaumeCredentials,
  winterbaumeEndpoint,
} from "@moriyoshi/seifert-testing";
import { create as kmsVault } from "@moriyoshi/seifert-vault-kms";
import { describe, expect, it } from "vitest";
import { stsCredentialVerifier } from "./runtime.js";

/**
 * Opt-in: `SEIFERT_TEST_WINTERBAUME=http://127.0.0.1:<port>` runs the control plane on the aws
 * platform's adapters against winterbaume: the DynamoDB store (the table as the module makes it),
 * the S3 blob store, a versioned S3 source bucket the scheduler pins archives in, the KMS vault and
 * the S3 audit archive with Object Lock. Two parts stand in for what the emulator cannot run:
 * the in-process orchestrator drives the same `JobWorkflow` steps Step Functions would (its
 * executions do not progress there), and the runner is the scripted one, writing its records
 * through the same DynamoDB store (the real runner would need the job role and the Lambda or ECS
 * credential endpoints). Skipped without the variable, so `pnpm test` needs no emulator.
 */
const endpoint = winterbaumeEndpoint(process.env.SEIFERT_TEST_WINTERBAUME);
const ISSUER = "http://127.0.0.1/seifert-winterbaume-test";
/**
 * Also opt-in: `SEIFERT_TEST_RUNNER_IMAGE` (a runner image built from this tree, e.g. by
 * `seifert build` and `docker build`) runs the real runner in docker against the same emulator;
 * `SEIFERT_TEST_DOCKER` names the docker CLI (`/usr/bin/docker` by default) and `DOCKER_CONFIG`
 * is passed on to it.
 */
const RUNNER_IMAGE = process.env.SEIFERT_TEST_RUNNER_IMAGE;
const DOCKER = process.env.SEIFERT_TEST_DOCKER ?? "/usr/bin/docker";
/** winterbaume's account: the runner checks the target role's caller identity against it. */
const EMULATOR_ACCOUNT = "123456789012";

/** The table shape, read from the HCL module so the test cannot drift from what Terraform makes. */
async function tableShape(): Promise<Record<string, unknown>> {
  const source = await readFile(
    new URL("../../../../infra/modules/aws/dynamodb/main.tf", import.meta.url),
    "utf8",
  );
  const capture = (expression: RegExp) => {
    const match = source.match(expression);
    if (!match?.[1])
      throw new Error(`Unsupported DynamoDB module shape: ${expression}`);
    return match[1];
  };
  const pk = capture(/hash_key\s*=\s*"([^"]+)"/);
  const sk = capture(/range_key\s*=\s*"([^"]+)"/);
  return {
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [pk, sk].map((AttributeName) => ({
      AttributeName,
      AttributeType: "S",
    })),
    KeySchema: [
      { AttributeName: pk, KeyType: "HASH" },
      { AttributeName: sk, KeyType: "RANGE" },
    ],
  };
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

async function issuerKey() {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const token = async (sub: string, claims: Record<string, unknown> = {}) => {
    const enc = (v: unknown) =>
      b64url(new TextEncoder().encode(JSON.stringify(v)));
    const now = Math.floor(Date.now() / 1000);
    const input = `${enc({ alg: "ES256", kid: "k1", typ: "JWT" })}.${enc({
      iss: ISSUER,
      aud: "seifert-winterbaume",
      sub,
      iat: now - 5,
      exp: now + 600,
      ...claims,
    })}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      new TextEncoder().encode(input),
    );
    return `${input}.${b64url(new Uint8Array(signature))}`;
  };
  return {
    jwks: {
      keys: [{ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, kid: "k1" }],
    },
    token,
  };
}

/** A one-file-at-a-time ustar archive, gzipped (what a stack's source object holds). */
function tarGz(files: Record<string, string>): Uint8Array {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text, "utf8");
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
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
  return new Uint8Array(gzipSync(Buffer.concat(blocks)));
}

interface WorldOptions {
  /** The stack's source archive, given the bucket its state goes to. */
  archive?: (stateBucket: string) => Uint8Array;
  /** The executor, given what the real runner's settings need; the scripted runner otherwise. */
  executor?: (context: {
    store: Store;
    settings: Record<string, string>;
  }) => Executor;
  /** The stack's target account (winterbaume's own for a real runner's identity check). */
  accountId?: string;
  /** The stack's credential slots (`credentials.slots` of its registry entry). */
  slots?: NonNullable<NonNullable<StackEntryInput["credentials"]>["slots"]>;
}

async function world(options: WorldOptions = {}) {
  const e = endpoint as string;
  const aws = { credentials: winterbaumeCredentials };
  const table = uniqueName("seifert-store");
  await createTable(e, table, await tableShape());
  const blobBucket = uniqueName("seifert-blob");
  const sourceBucket = uniqueName("seifert-src");
  const auditBucket = uniqueName("seifert-audit");
  await createBucket(e, blobBucket, { versioned: true });
  await createBucket(e, sourceBucket, { versioned: true });
  await createBucket(e, auditBucket, { objectLock: true });
  const stateBucket = uniqueName("seifert-state");
  await createBucket(e, stateBucket, { versioned: true });
  const archiveKey = "stacks/net/stack.tar.gz";
  const pinned = (await putObject(
    e,
    sourceBucket,
    archiveKey,
    options.archive?.(stateBucket) ??
      new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3]),
  )) as string;
  const store = dynamoStore(
    { table, region: WINTERBAUME_REGION, endpoint: e },
    aws,
  );
  const blob = s3Blob(
    {
      bucket: blobBucket,
      region: WINTERBAUME_REGION,
      endpoint: `${e}/`,
      forcePathStyle: true,
    },
    aws,
  );
  const keyId = await createKmsKey(e, "SYMMETRIC_DEFAULT");
  const macKeyId = await createKmsKey(e, "HMAC_256");
  const vault = kmsVault({ keyId, macKeyId, endpoint: e }, aws);
  const sources = {
    s3: s3Source(
      {
        region: WINTERBAUME_REGION,
        endpoint: e,
        forcePathStyle: true,
        locations: [{ bucket: sourceBucket, prefix: "stacks/" }],
      },
      aws,
    ),
  };
  const registry = registryOf({
    net: stackEntry({
      source: { type: "s3", bucket: sourceBucket, key: archiveKey },
      ...(options.accountId
        ? {
            target: {
              accountId: options.accountId,
              region: WINTERBAUME_REGION,
              roleArn: `arn:aws:iam::${options.accountId}:role/seifert-target`,
            },
            planAccess: {
              roleArn: `arn:aws:iam::${options.accountId}:role/seifert-plan`,
            },
          }
        : {}),
      approval: {
        timeout: "1h",
        stages: [
          {
            name: "owners",
            obligations: [
              { id: "owners", scope: "all", require: { human: 1 } },
            ],
          },
        ],
      },
      ...(options.slots ? { credentials: { slots: options.slots } } : {}),
    }),
  });
  const stacks = (name: string) => registry.get(name);
  const clock = systemClock;
  const scheduler = new Scheduler({
    store,
    clock,
    ids: randomIds,
    sources,
    credentialSlots: () => [],
  });
  // The real runner reaches the emulator from its container (`SEIFERT_AWS_ENDPOINT`).
  const fromRunner = e.replace("127.0.0.1", "host.docker.internal");
  const executor =
    options.executor?.({
      store,
      settings: {
        SEIFERT_REGION: WINTERBAUME_REGION,
        SEIFERT_AWS_ENDPOINT: fromRunner,
        SEIFERT_JOB_ROLE_ARN: `arn:aws:iam::${options.accountId ?? "123456789012"}:role/seifert-job`,
        SEIFERT_STORE_TABLE: table,
        SEIFERT_BLOB_BUCKET: blobBucket,
        SEIFERT_VAULT_KEY_ID: keyId,
        SEIFERT_VAULT_MAC_KEY_ID: macKeyId,
        SEIFERT_SOURCES: JSON.stringify({
          s3: {
            adapter: "source-s3",
            config: {
              endpoint: fromRunner,
              forcePathStyle: true,
              locations: [{ bucket: sourceBucket, prefix: "stacks/" }],
            },
          },
        }),
      },
    }) ??
    new ScriptedExecutor(
      (jobId) => store.runnerJournal(jobId),
      reportingRunner(),
    );
  const engine: { current?: Orchestrator } = {};
  const workflow = new JobWorkflow({
    store,
    scheduler,
    stacks,
    sources,
    vault,
    executors: { ecs: executor },
    clock,
    blob,
    auditExporter: new AuditExporter({
      store,
      clock,
      archive: auditS3(
        {
          bucket: auditBucket,
          region: WINTERBAUME_REGION,
          endpoint: e,
          forcePathStyle: true,
        },
        aws,
      ),
    }),
    orchestrator: {
      async resume(gate) {
        await engine.current?.resume(gate);
      },
    },
  });
  const orchestrator = inProcessOrchestrator(
    { leasePollMs: 100, runPollMs: 100, stopWaitMs: 100 },
    { steps: workflow, clock },
  );
  engine.current = orchestrator;
  const key = await issuerKey();
  const app = createApiApp({
    authenticate: createAuthenticator({
      entry: "api",
      settings: parseAuthSettings({
        issuers: [
          {
            issuer: ISSUER,
            audience: "seifert-winterbaume",
            algorithms: ["ES256"],
            jwks: key.jwks,
            canonicalId: { type: "claim", claim: "sub", prefix: "test:" },
            actors: [
              { claim: "actor_type", value: "human", actor: "human" },
              { claim: "iss", value: ISSUER, actor: "workload" },
            ],
            grants: [
              {
                claim: "sub",
                value: "ci",
                stacks: ["net"],
                scopes: [
                  "plan:create",
                  "apply:create",
                  "stack:read",
                  "stack:unlock",
                ],
              },
              {
                claim: "sub",
                value: "alice",
                stacks: ["net"],
                scopes: ["plan:approve", "stack:read", "credentials:supply"],
              },
            ],
          },
        ],
      }),
      now: () => Math.floor(Date.now() / 1000),
    }),
    scheduler,
    store,
    stacks,
    stackNames: () => [...registry.keys()],
    blob,
    orchestrator,
    clock,
    vault,
    // Lent credentials are checked against the emulator's STS (caller identity, trial AssumeRole).
    verifier: stsCredentialVerifier({ endpoint: e }),
  });
  const call = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ) => {
    const response = await app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // biome-ignore lint/suspicious/noExplicitAny: test answers are read loosely.
    return { status: response.status, body: (await response.json()) as any };
  };
  return { store, scheduler, call, key, pinned, executor, stateBucket };
}

describe.skipIf(!endpoint)(
  "the aws adapters integrated, against winterbaume",
  () => {
    it("plans, waits at the gate, takes a human approval, applies and exports the audit trail", async () => {
      const { store, call, key, pinned } = await world();
      const ci = await key.token("ci");
      const alice = await key.token("alice", { actor_type: "human" });
      const until = async (jobId: string, statuses: string[]) => {
        const end = Date.now() + 60_000;
        for (;;) {
          const shown = await call("GET", `/v1/jobs/${jobId}`, ci);
          if (statuses.includes(shown.body.job?.status)) return shown.body;
          if (Date.now() > end)
            throw new Error(
              `job ${jobId} stuck: ${JSON.stringify(shown.body)}`,
            );
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      };
      // Two plans race for the stack's lease: both reach the gate, one at a time.
      const plans = await Promise.all(
        [1, 2].map(async () =>
          call("POST", "/v1/stacks/net/jobs", ci, { kind: "plan" }),
        ),
      );
      for (const plan of plans)
        expect(plan.status, JSON.stringify(plan.body)).toBe(201);
      const ids = plans.map((p) => p.body.job.id as string);
      const gated = await Promise.all(
        ids.map((id) => until(id, ["AWAITING_APPROVAL", "FAILED"])),
      );
      for (const job of gated) expect(job.job.status).toBe("AWAITING_APPROVAL");
      // The scheduler pinned the archive's S3 version through the real source adapter.
      expect(gated[0].job.source).toMatchObject({ versionId: pinned });
      const planId = gated[0].job.planId as string;
      const shown = await call("GET", `/v1/plans/${planId}/approval`, alice);
      expect(shown.status).toBe(200);
      expect(shown.body.eligibleObligations).toEqual(["owners"]);
      const approved = await call(
        "POST",
        `/v1/plans/${planId}/decisions`,
        alice,
        {
          decision: "approve",
          obligations: ["owners"],
          planSha256: shown.body.plan.sha256,
          fingerprints: {
            owners: shown.body.plan.obligationFingerprints.owners ?? null,
          },
        },
      );
      expect(approved.status, JSON.stringify(approved.body)).toBe(201);
      await until(ids[0] as string, ["ARMED"]);
      const apply = await call("POST", "/v1/stacks/net/jobs", ci, {
        kind: "apply",
        planId,
      });
      expect(apply.status, JSON.stringify(apply.body)).toBe(201);
      const applied = await until(apply.body.job.id, ["SUCCEEDED", "FAILED"]);
      expect(applied.job.status).toBe("SUCCEEDED");
      // The lease is free again and the audit trail reached the Object Lock bucket.
      // Two plans and the apply each held it once, in turn (the fencing token counts them).
      expect(await store.getLease("net")).toEqual({
        stack: "net",
        fencingToken: 3,
      });
      const state = await store.getStackState("net");
      expect(state?.generation).toBe(1);
      expect(state?.auditCursor).toBeDefined();
    }, 120_000);
  },
);

/**
 * The executor-local docker mode as ECS would run the image: the base credentials as the
 * container's environment (the executor passes `SEIFERT_*` settings only, so the spawn adds the
 * two by name) and the runner as PID 1, without `--init`, so its handover makes tini PID 1 and
 * the `/proc/<pid>/environ` check passes as on Fargate.
 */
function dockerExecutor(
  settings: Record<string, string>,
  lines: string[],
): Executor {
  const credentials = winterbaumeCredentials();
  return localExecutor(
    {
      mode: "docker",
      docker: DOCKER,
      image: RUNNER_IMAGE as string,
      maxTimeoutSec: 3600,
      settings,
      addHosts: ["host.docker.internal:host-gateway"],
      killGraceMs: 10_000,
    },
    {
      spawn: (command, args, options) => {
        const image = args.at(-1) as string;
        return spawn(
          command,
          [
            ...args.slice(0, -1).filter((arg) => arg !== "--init"),
            "-e",
            "AWS_ACCESS_KEY_ID",
            "-e",
            "AWS_SECRET_ACCESS_KEY",
            image,
          ],
          {
            env: {
              ...options.env,
              AWS_ACCESS_KEY_ID: credentials.accessKeyId,
              AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
              ...(process.env.DOCKER_CONFIG
                ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG }
                : {}),
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      },
      output: (jobId, line) => lines.push(`${jobId}: ${line}`),
    },
  );
}

describe.skipIf(!endpoint || !RUNNER_IMAGE)(
  "the real runner against winterbaume",
  () => {
    it("pulls the pinned archive, plans and applies with Terraform, its state in the emulator's S3", async () => {
      const lines: string[] = [];
      const fromRunner = (endpoint as string).replace(
        "127.0.0.1",
        "host.docker.internal",
      );
      const { call, key, pinned, stateBucket, store, scheduler } = await world({
        accountId: EMULATOR_ACCOUNT,
        executor: ({ settings }) => dockerExecutor(settings, lines),
        archive: (bucket) =>
          tarGz({
            "main.tf": `terraform {
  backend "s3" {
    bucket                      = "${bucket}"
    key                         = "net/terraform.tfstate"
    region                      = "${WINTERBAUME_REGION}"
    endpoints                   = { s3 = "${fromRunner}" }
    use_path_style              = true
    use_lockfile                = true
    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_region_validation      = true
  }
}
resource "terraform_data" "demo" {
  input = "from the real runner"
}
output "message" {
  value = terraform_data.demo.output
}
`,
            ".terraform.lock.hcl":
              "# No providers to lock: terraform_data is built in.\n",
          }),
      });
      const ci = await key.token("ci");
      const alice = await key.token("alice", { actor_type: "human" });
      const until = async (jobId: string, statuses: string[]) => {
        const end = Date.now() + 240_000;
        for (;;) {
          const shown = await call("GET", `/v1/jobs/${jobId}`, ci);
          if (statuses.includes(shown.body.job?.status)) return shown.body;
          if (Date.now() > end)
            throw new Error(
              `job ${jobId} stuck: ${JSON.stringify(shown.body)}\n${lines.join("\n")}`,
            );
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      };
      const plan = await call("POST", "/v1/stacks/net/jobs", ci, {
        kind: "plan",
      });
      expect(plan.status, JSON.stringify(plan.body)).toBe(201);
      const gated = await until(plan.body.job.id, [
        "AWAITING_APPROVAL",
        "FAILED",
        "PRECONDITION_FAILED",
        "TIMED_OUT",
      ]);
      expect(
        gated.job.status,
        `${JSON.stringify(gated)}\n${lines.join("\n")}`,
      ).toBe("AWAITING_APPROVAL");
      expect(gated.job.source).toMatchObject({ versionId: pinned });
      expect(gated.runner.reports.plan?.status).toBe("PLANNED");
      const planId = gated.job.planId as string;
      const shown = await call("GET", `/v1/plans/${planId}/approval`, alice);
      const approved = await call(
        "POST",
        `/v1/plans/${planId}/decisions`,
        alice,
        {
          decision: "approve",
          obligations: ["owners"],
          planSha256: shown.body.plan.sha256,
          fingerprints: {
            owners: shown.body.plan.obligationFingerprints.owners ?? null,
          },
        },
      );
      expect(approved.status, JSON.stringify(approved.body)).toBe(201);
      await until(plan.body.job.id, ["ARMED"]);
      const apply = await call("POST", "/v1/stacks/net/jobs", ci, {
        kind: "apply",
        planId,
      });
      expect(apply.status, JSON.stringify(apply.body)).toBe(201);
      const applied = await until(apply.body.job.id, [
        "SUCCEEDED",
        "FAILED",
        "TIMED_OUT",
      ]);
      expect(
        applied.job.status,
        `${JSON.stringify(applied)}\n${lines.join("\n")}`,
      ).toBe("SUCCEEDED");
      // Terraform wrote the state through the S3 backend, with the credentials the runner served.
      const state = JSON.parse(
        (await getObject(
          endpoint as string,
          stateBucket,
          "net/terraform.tfstate",
        )) as string,
      );
      expect(state.outputs.message.value).toBe("from the real runner");
      // A lock left behind (a killed Terraform prints no ID): the force-unlock job finds it in
      // the backend's lock file at the emulator and releases it.
      const lockId = "5e7d1c2a-3b4f-4c6d-8e9f-0a1b2c3d4e5f";
      await putObject(
        endpoint as string,
        stateBucket,
        "net/terraform.tfstate.tflock",
        new TextEncoder().encode(
          JSON.stringify({
            ID: lockId,
            Operation: "OperationTypeApply",
            Info: "",
            Who: "runner@seifert",
            Version: "1.15.8",
            Created: new Date().toISOString(),
            Path: `${stateBucket}/net/terraform.tfstate`,
          }),
        ),
      );
      await scheduler.markNeedsAttention("net", { jobId: apply.body.job.id });
      const unlock = await call("POST", "/v1/stacks/net/unlock", ci, {
        reason: "a lock left behind",
      });
      expect(unlock.status, JSON.stringify(unlock.body)).toBe(201);
      const unlocked = await until(unlock.body.job.id, [
        "SUCCEEDED",
        "FAILED",
        "TIMED_OUT",
      ]);
      expect(
        unlocked.job.status,
        `${JSON.stringify(unlocked)}\n${lines.join("\n")}`,
      ).toBe("SUCCEEDED");
      expect(
        await getObject(
          endpoint as string,
          stateBucket,
          "net/terraform.tfstate.tflock",
        ),
      ).toBeUndefined();
      expect((await store.getStackState("net"))?.attention).toBeUndefined();
    }, 600_000);
  },
);

/**
 * Plan through the API, approve as a human, apply; the applied job's view (or a failure). With
 * `lend`, the plan then waits in AWAITING_CREDENTIALS until `lend` has supplied its slots.
 */
async function planApprovedApplied(
  w: Awaited<ReturnType<typeof world>>,
  lines: string[],
  lend?: (planId: string, alice: string) => Promise<void>,
) {
  const ci = await w.key.token("ci");
  const alice = await w.key.token("alice", { actor_type: "human" });
  const until = async (jobId: string, statuses: string[]) => {
    const end = Date.now() + 240_000;
    for (;;) {
      const shown = await w.call("GET", `/v1/jobs/${jobId}`, ci);
      if (statuses.includes(shown.body.job?.status)) return shown.body;
      if (Date.now() > end)
        throw new Error(
          `job ${jobId} stuck: ${JSON.stringify(shown.body)}\n${lines.join("\n")}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  const plan = await w.call("POST", "/v1/stacks/net/jobs", ci, {
    kind: "plan",
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(201);
  const gated = await until(plan.body.job.id, [
    "AWAITING_APPROVAL",
    "FAILED",
    "PRECONDITION_FAILED",
    "TIMED_OUT",
  ]);
  expect(
    gated.job.status,
    `${JSON.stringify(gated)}\n${lines.join("\n")}`,
  ).toBe("AWAITING_APPROVAL");
  const planId = gated.job.planId as string;
  const shown = await w.call("GET", `/v1/plans/${planId}/approval`, alice);
  const approved = await w.call(
    "POST",
    `/v1/plans/${planId}/decisions`,
    alice,
    {
      decision: "approve",
      obligations: ["owners"],
      planSha256: shown.body.plan.sha256,
      fingerprints: {
        owners: shown.body.plan.obligationFingerprints.owners ?? null,
      },
    },
  );
  expect(approved.status, JSON.stringify(approved.body)).toBe(201);
  if (lend) {
    await until(plan.body.job.id, ["AWAITING_CREDENTIALS"]);
    await lend(planId, alice);
  }
  await until(plan.body.job.id, ["ARMED"]);
  const apply = await w.call("POST", "/v1/stacks/net/jobs", ci, {
    kind: "apply",
    planId,
  });
  expect(apply.status, JSON.stringify(apply.body)).toBe(201);
  const applied = await until(apply.body.job.id, [
    "SUCCEEDED",
    "FAILED",
    "TIMED_OUT",
  ]);
  expect(
    applied.job.status,
    `${JSON.stringify(applied)}\n${lines.join("\n")}`,
  ).toBe("SUCCEEDED");
  return { gated, applied };
}

/**
 * Also opt-in: `SEIFERT_TEST_AWS_PROVIDER_LOCK` names a `.terraform.lock.hcl` for hashicorp/aws
 * that the runner image's provider mirror holds (the image's own provider set's lock file).
 */
const AWS_PROVIDER_LOCK = process.env.SEIFERT_TEST_AWS_PROVIDER_LOCK;

/** A stack with the AWS provider pointed at the emulator, its state in the emulator's S3. */
function awsProviderStack(
  bucket: string,
  fromRunner: string,
  made: string,
  lock: string,
): Uint8Array {
  return tarGz({
    "main.tf": `terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
  backend "s3" {
    bucket                      = "${bucket}"
    key                         = "net/terraform.tfstate"
    region                      = "${WINTERBAUME_REGION}"
    endpoints                   = { s3 = "${fromRunner}" }
    use_path_style              = true
    use_lockfile                = true
    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_region_validation      = true
  }
}
provider "aws" {
  region                      = "${WINTERBAUME_REGION}"
  s3_use_path_style           = true
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_region_validation      = true
  endpoints {
    s3  = "${fromRunner}"
    sts = "${fromRunner}"
  }
}
resource "aws_s3_bucket" "made" {
  bucket = "${made}"
}
output "bucket" {
  value = aws_s3_bucket.made.bucket
}
`,
    ".terraform.lock.hcl": lock,
  });
}

/** The bucket exists in the emulator (an object can be written to it) and the state names it. */
async function expectBucket(made: string, stateBucket: string) {
  await putObject(
    endpoint as string,
    made,
    "probe",
    new TextEncoder().encode("x"),
  );
  const state = JSON.parse(
    (await getObject(
      endpoint as string,
      stateBucket,
      "net/terraform.tfstate",
    )) as string,
  );
  expect(state.outputs.bucket.value).toBe(made);
}

describe.skipIf(!endpoint || !RUNNER_IMAGE || !AWS_PROVIDER_LOCK)(
  "the real runner with the AWS provider against winterbaume",
  () => {
    const fromRunner = () =>
      (endpoint as string).replace("127.0.0.1", "host.docker.internal");

    it("creates an S3 bucket with the AWS provider, on the credentials the runner serves Terraform", async () => {
      const lines: string[] = [];
      const made = uniqueName("seifert-made");
      const lock = await readFile(AWS_PROVIDER_LOCK as string, "utf8");
      const w = await world({
        accountId: EMULATOR_ACCOUNT,
        executor: ({ settings }) => dockerExecutor(settings, lines),
        archive: (bucket) => awsProviderStack(bucket, fromRunner(), made, lock),
      });
      const { gated } = await planApprovedApplied(w, lines);
      expect(gated.runner.reports.plan?.status).toBe("PLANNED");
      await expectBucket(made, w.stateBucket);
    }, 600_000);

    it("applies with an approver's lent credentials, which the provider takes from the slot's endpoint", async () => {
      const lines: string[] = [];
      // Alice's own short-lived session in the emulator's account (what an SSO login would give).
      const lent = await assumeRole(
        { region: WINTERBAUME_REGION, endpoint: endpoint as string },
        async () => winterbaumeCredentials(),
        {
          roleArn: `arn:aws:iam::${EMULATOR_ACCOUNT}:role/Approver`,
          sessionName: "alice",
          tags: {},
        },
      );
      const made = uniqueName("seifert-lent");
      const lock = await readFile(AWS_PROVIDER_LOCK as string, "utf8");
      const w = await world({
        accountId: EMULATOR_ACCOUNT,
        executor: ({ settings }) => dockerExecutor(settings, lines),
        archive: (bucket) => awsProviderStack(bucket, fromRunner(), made, lock),
        slots: [
          {
            id: "prod",
            accountId: EMULATOR_ACCOUNT,
            mode: "direct",
            suppliedBy: { obligations: ["owners"] },
            principalBinding: {
              type: "mapping",
              principals: {
                "test:alice": [
                  `arn:aws:sts::${EMULATOR_ACCOUNT}:assumed-role/Approver/alice`,
                ],
              },
            },
          },
        ],
      });
      await planApprovedApplied(w, lines, async (planId, alice) => {
        const supplied = await w.call(
          "POST",
          `/v1/plans/${planId}/credentials`,
          alice,
          {
            slot: "prod",
            credentials: {
              accessKeyId: lent.accessKeyId,
              secretAccessKey: lent.secretAccessKey,
              sessionToken: lent.sessionToken,
              expiration: lent.expiration.toISOString(),
            },
          },
        );
        expect(supplied.status, JSON.stringify(supplied.body)).toBe(201);
      });
      await expectBucket(made, w.stateBucket);
      // The runner's output never carries the lent secret.
      expect(lines.join("\n")).not.toContain(lent.secretAccessKey);
    }, 600_000);
  },
);
