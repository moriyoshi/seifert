import { readFile } from "node:fs/promises";
import { create as auditS3 } from "@moriyoshi/seifert-audit-s3";
import { create as s3Blob } from "@moriyoshi/seifert-blob-s3";
import {
  AuditExporter,
  JobWorkflow,
  type Orchestrator,
  parseAuthSettings,
  randomIds,
  Scheduler,
  systemClock,
} from "@moriyoshi/seifert-core";
import { createApiApp, createAuthenticator } from "@moriyoshi/seifert-http";
import { create as inProcessOrchestrator } from "@moriyoshi/seifert-orchestrator-inprocess";
import { create as s3Source } from "@moriyoshi/seifert-source-s3";
import { create as dynamoStore } from "@moriyoshi/seifert-store-dynamodb";
import {
  createBucket,
  createKmsKey,
  createTable,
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

async function world() {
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
  const archiveKey = "stacks/net/stack.tar.gz";
  const pinned = (await putObject(
    e,
    sourceBucket,
    archiveKey,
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
  const vault = kmsVault(
    {
      keyId: await createKmsKey(e, "SYMMETRIC_DEFAULT"),
      macKeyId: await createKmsKey(e, "HMAC_256"),
      endpoint: e,
    },
    aws,
  );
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
  const executor = new ScriptedExecutor(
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
                scopes: ["plan:create", "apply:create", "stack:read"],
              },
              {
                claim: "sub",
                value: "alice",
                stacks: ["net"],
                scopes: ["plan:approve", "stack:read"],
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
  return { store, call, key, pinned, executor };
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
