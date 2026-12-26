import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { create as fsBlobStore } from "@moriyoshi/seifert-blob-fs";
import { fsBlob } from "@moriyoshi/seifert-blob-fs/deployment";
import {
  bundleDigestOf,
  type DeploymentConfig,
  deliverReview,
  env,
  evaluationPolicySchema,
  evaluationSetDigest,
  generateSeifertKeyPair,
  newAttemptKey,
  parseEvalSet,
  planBlobKey,
  type ReviewBundle,
  type ReviewerEvaluation,
  reviewerConfigDigest,
  runReviewerEvaluation,
  validateDeployment,
  verifyReviewRequest,
  verifyVerdict,
} from "@moriyoshi/seifert-core";
import { localExecutor } from "@moriyoshi/seifert-executor-local/deployment";
import { inProcessOrchestrator } from "@moriyoshi/seifert-orchestrator-inprocess/deployment";
import { httpReviewer } from "@moriyoshi/seifert-reviewer-http/deployment";
import { secretSigner } from "@moriyoshi/seifert-signer-secret/deployment";
import { s3Source } from "@moriyoshi/seifert-source-s3/deployment";
import { create as openStore } from "@moriyoshi/seifert-store-sqlite";
import { sqliteStore } from "@moriyoshi/seifert-store-sqlite/deployment";
import {
  cautiousVerdict,
  type RunnerScript,
  reportingRunner,
  reviewerKeyPair,
  ScriptedExecutor,
  signedVerdictFor,
} from "@moriyoshi/seifert-testing";
import { localVault } from "@moriyoshi/seifert-vault-local/deployment";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  evaluationReviewer,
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
  sts?: string,
  dashboard = false,
  /** A managed reviewer `scripted` at this endpoint (S11a), with its record when evaluated. */
  reviewer?: { url: string; evaluation?: ReviewerEvaluation },
): DeploymentConfig {
  return {
    name: "standalone-test",
    ...(reviewer
      ? {
          // Requests are signed with the deployment's signer (S11a), whose keys the API serves.
          signer: secretSigner({ secret: env("SEIFERT_TEST_SIGNER_JWK") }),
          reviewers: {
            scripted: httpReviewer({
              url: reviewer.url,
              auth: "signature",
              verdictKeys: REVIEWER_PAIR.verdictKeys,
              timeoutSec: 60,
              evaluationPolicy: { runs: 2 },
              ...(reviewer.evaluation
                ? { evaluation: reviewer.evaluation }
                : {}),
            }),
          },
        }
      : {}),
    platform: standalonePlatform({
      roles: dashboard
        ? ["api", "steps", "runner", "dashboard"]
        : ["api", "steps", "runner"],
      split: [],
      stateDirectory: state,
      port: 0,
      ...(sts ? { sts: { endpoint: sts } } : {}),
      // The development proxy signs Carol in (S10); her groups come from the assertion.
      ...(dashboard
        ? {
            dashboard: {
              port: 0,
              devUsers: {
                carol: { email: "carol@example.com", groups: ["owners"] },
              },
            },
          }
        : {}),
    }),
    ...(dashboard
      ? {
          proxyAuth: {
            preset: "dev" as const,
            actors: [
              {
                claim: "email",
                value: "carol@example.com",
                actor: "human" as const,
              },
            ],
            grants: [
              {
                claim: "groups",
                value: "owners",
                stacks: ["gated"],
                scopes: ["plan:approve" as const, "job:cancel" as const],
              },
            ],
          },
        }
      : {}),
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
            stacks: ["demo", "gated", "lent", "reviewed"],
            scopes: ["plan:create", "apply:create", "job:cancel"],
          },
          {
            claim: "repository_id",
            value: "2",
            stacks: ["lent"],
            scopes: ["credentials:supply", "stack:read"],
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
            stacks: ["gated", "reviewed"],
            scopes: ["plan:approve", "apply:create", "stack:read"],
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

/** The `lent` stack: one direct mode credential slot that only `gha:repo/2`'s session may fill. */
const APPROVER_ARN = "arn:aws:sts::000000000000:assumed-role/Approver/two";
const lentRegistry = {
  ...registry,
  lent: {
    ...registry.demo,
    source: { ...registry.demo.source, key: "stacks/lent/stack.tar.gz" },
    credentials: {
      slots: [
        {
          id: "prod",
          accountId: "000000000000",
          mode: "direct",
          principalBinding: {
            type: "mapping",
            principals: { "gha:repo/2": [APPROVER_ARN] },
          },
        },
      ],
    },
  },
};

/** The `reviewed` stack (S11a): the managed reviewer `scripted` and one human, in one stage. */
const reviewedRegistry = {
  ...lentRegistry,
  reviewed: {
    ...registry.gated,
    source: { ...registry.gated.source, key: "stacks/reviewed/stack.tar.gz" },
    approval: {
      timeout: "1h",
      stages: [
        {
          name: "owners",
          obligations: [
            {
              id: "ai-review",
              scope: "all",
              require: { ai: 1, reviewers: ["scripted"] },
            },
            { id: "owners", scope: "all", require: { human: 1 } },
          ],
        },
      ],
    },
  },
};

/** Seifert's signing key (the standalone signer) and the scripted reviewer's own key. */
const SIGNER = await generateSeifertKeyPair();
const SIGNER_JWK = JSON.stringify(SIGNER.privateJwk);
const REVIEWER_PAIR = await reviewerKeyPair();

/**
 * A reviewer endpoint on loopback: it checks Seifert's signature against Seifert's public keys,
 * answers 202, then signs `cautiousVerdict` with its own key and POSTs it to the request's
 * callback.
 */
async function reviewerServer(): Promise<{
  url: string;
  close(): void;
  reviewed: string[];
}> {
  const reviewed: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", async () => {
      const checked = await verifyReviewRequest(body, {
        jwks: SIGNER.publicJwks,
        audience: "reviewer:scripted",
        now: Date.now(),
      });
      if (!checked.ok) {
        response.writeHead(401).end(checked.reason);
        return;
      }
      reviewed.push(checked.claims.planId);
      response.writeHead(202).end();
      const verdict = cautiousVerdict(
        JSON.parse(checked.bundle) as ReviewBundle,
      );
      const jws = await signedVerdictFor(
        REVIEWER_PAIR,
        checked.claims,
        verdict,
        {
          issuedAt: Math.floor(Date.now() / 1000),
        },
      );
      await fetch(checked.claims.callbackUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ verdict: jws }),
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/review`,
    close: () => server.close(),
    reviewed,
  };
}

/** Takes verdicts for an evaluation run outside a running platform (the CLI has its own). */
async function verdictCatcher() {
  const waiting = new Map<string, (jws: unknown) => void>();
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const planId = decodeURIComponent(
        /^\/v1\/plans\/([^/]+)\//.exec(request.url ?? "")?.[1] ?? "",
      );
      waiting.get(planId)?.((JSON.parse(body) as { verdict: unknown }).verdict);
      response.writeHead(202).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    next: (planId: string) =>
      new Promise<unknown>((resolve) => waiting.set(planId, resolve)),
    close: () => server.close(),
  };
}

/**
 * The deployment with the scripted reviewer evaluated against the repository's set (it is the
 * reviewer that will run, so the record is honest), and the set's digest for the platform.
 */
async function evaluatedDeployment(
  state: string,
  reviewer: { url: string },
  options: {
    runner?: { bundle: string; mirror: string };
    sts?: string;
    dashboard?: boolean;
  } = {},
) {
  const directory = join(
    import.meta.dirname,
    "../../../../evals/reviewer/cases",
  );
  const { readdir } = await import("node:fs/promises");
  const set = parseEvalSet(
    await Promise.all(
      (await readdir(directory))
        .filter((n) => n.endsWith(".json"))
        .sort()
        .map(async (n) =>
          JSON.parse(await readFile(join(directory, n), "utf8")),
        ),
    ),
  );
  if (!set.ok) throw new Error(set.issues.join("; "));
  const plain = deploymentOf(
    state,
    options.runner,
    options.sts,
    options.dashboard,
    reviewer,
  );
  const environment = { SEIFERT_TEST_SIGNER_JWK: SIGNER_JWK };
  const selection = plain.reviewers?.scripted;
  const managed = evaluationReviewer(plain, "scripted", { environment });
  const catcher = await verdictCatcher();
  try {
    const run = await runReviewerEvaluation({
      cases: set.cases,
      policy: evaluationPolicySchema.parse({ runs: 2 }),
      reviewerConfig: await reviewerConfigDigest(
        "reviewer-http",
        selection?.config,
      ),
      now: Date.now(),
      ask: async (entry, bundle, attempt) => {
        const planId = `eval-${entry.id}-${attempt}`;
        const text = JSON.stringify(bundle);
        const claims = {
          iss: "seifert:standalone-test",
          aud: "reviewer:scripted",
          planId,
          reviewer: "scripted",
          attemptKey: newAttemptKey(),
          bundleDigest: await bundleDigestOf(text),
          callbackUrl: `${catcher.origin}/v1/plans/${planId}/reviews/scripted`,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 60,
        };
        const verdict = catcher.next(planId);
        const delivered = await deliverReview(managed.reviewer, {
          claims,
          bundle: text,
        });
        if (!delivered.accepted) throw new Error(delivered.reason);
        return verifyVerdict(await verdict, {
          keys: REVIEWER_PAIR.verdictKeys,
          expected: claims,
          now: Date.now(),
          requestedAt: claims.iat * 1000,
          expiresAt: claims.exp * 1000,
        });
      },
    });
    expect(run.record.passed).toBe(true);
    return {
      deployment: deploymentOf(
        state,
        options.runner,
        options.sts,
        options.dashboard,
        {
          ...reviewer,
          evaluation: run.record,
        },
      ),
      evalSet: await evaluationSetDigest(set.cases),
    };
  } finally {
    catcher.close();
  }
}

/** The reviewed stack: the reviewer and a human approve (in either order), then the apply runs. */
async function planReviewApply(standalone: Standalone, timeoutMs: number) {
  const submitted = await call(
    standalone,
    "POST",
    "/v1/stacks/reviewed/jobs",
    { kind: "plan", variables: { message: "reviewed" } },
    REQUESTER,
  );
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
  const jobId = submitted.body.job.id;
  const end = Date.now() + timeoutMs;
  let waiting: Answer;
  for (;;) {
    waiting = (await call(standalone, "GET", `/v1/jobs/${jobId}`)).body;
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
  const planId = waiting.job.planId;
  // A human decides at once, whether the review has answered or not.
  const shown = await call(
    standalone,
    "GET",
    `/v1/plans/${planId}/approval`,
    undefined,
    APPROVER,
  );
  const approved = await call(
    standalone,
    "POST",
    `/v1/plans/${planId}/decisions`,
    {
      decision: "approve",
      obligations: ["owners"],
      planSha256: shown.body.plan.sha256,
      fingerprints: {
        owners: shown.body.plan.obligationFingerprints.owners ?? null,
      },
    },
    APPROVER,
  );
  expect(approved.status, JSON.stringify(approved.body)).toBe(201);
  const plan = await until(
    standalone,
    jobId,
    ["ARMED", "FAILED", "APPROVAL_EXPIRED", "REJECTED"],
    timeoutMs,
  );
  expect(plan.job.status, JSON.stringify(plan)).toBe("ARMED");
  const view = await call(
    standalone,
    "GET",
    `/v1/plans/${planId}/approval`,
    undefined,
    APPROVER,
  );
  const verdict = view.body.decisions.find(
    (d: Answer) => d.principal.canonicalId === "reviewer:scripted",
  );
  expect(verdict).toMatchObject({
    decision: "approve",
    obligations: ["ai-review"],
    principal: { actor: "ai" },
    review: { reviewer: "scripted", risk: "low" },
  });
  const apply = await call(
    standalone,
    "POST",
    "/v1/stacks/reviewed/jobs",
    { kind: "apply", planId },
    REQUESTER,
  );
  expect(apply.status, JSON.stringify(apply.body)).toBe(201);
  const applied = await until(
    standalone,
    apply.body.job.id,
    ["SUCCEEDED", "FAILED", "PRECONDITION_FAILED", "TIMED_OUT"],
    timeoutMs,
  );
  expect(applied.job.status, JSON.stringify(applied)).toBe("SUCCEEDED");
  return { plan, applied, verdict };
}

/** A fake STS answering GetCallerIdentity for the approver's temporary key (no cloud). */
async function fakeSts(): Promise<{
  url: string;
  close(): void;
  seen: string[];
}> {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const key =
        /Credential=([^/]+)\//.exec(request.headers.authorization ?? "")?.[1] ??
        "";
      seen.push(key);
      if (key !== LENT.accessKeyId || !body.includes("GetCallerIdentity")) {
        response
          .writeHead(403, { "content-type": "application/json" })
          .end(JSON.stringify({ __type: "InvalidClientTokenId" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          GetCallerIdentityResponse: {
            GetCallerIdentityResult: {
              Account: "000000000000",
              Arn: APPROVER_ARN,
              UserId: "AROAEXAMPLE:two",
            },
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => server.close(),
    seen,
  };
}
const LENT = {
  accessKeyId: "ASIALENTLENTLENTLENT",
  secretAccessKey: "lent-secret-access-key-value-0000",
  sessionToken: "lent-session-token-value-000000000000",
  expiration: new Date(Date.now() + 4 * 3_600_000).toISOString(),
};

/** The lent stack: the plan waits for its slot, the approver lends, the plan arms, the apply runs. */
async function planLendApply(standalone: Standalone, timeoutMs: number) {
  const submitted = await call(
    standalone,
    "POST",
    "/v1/stacks/lent/jobs",
    { kind: "plan", variables: { message: "lent" } },
    REQUESTER,
  );
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
  const jobId = submitted.body.job.id;
  const waiting = await until(
    standalone,
    jobId,
    ["AWAITING_CREDENTIALS", "FAILED", "PRECONDITION_FAILED"],
    timeoutMs,
  );
  expect(waiting.job.status, JSON.stringify(waiting)).toBe(
    "AWAITING_CREDENTIALS",
  );
  const planId = waiting.job.planId;
  // The requester holds no credentials:supply; the approver's credentials bind to the approver.
  const refused = await call(
    standalone,
    "POST",
    `/v1/plans/${planId}/credentials`,
    { slot: "prod", credentials: LENT },
    REQUESTER,
  );
  expect(refused.status).toBe(403);
  const lent = await call(
    standalone,
    "POST",
    `/v1/plans/${planId}/credentials`,
    { slot: "prod", credentials: LENT },
    APPROVER,
  );
  expect(lent.status, JSON.stringify(lent.body)).toBe(201);
  expect(lent.body.credential).toMatchObject({
    slot: "prod",
    supplied: true,
    callerArn: APPROVER_ARN,
  });
  const plan = await until(
    standalone,
    jobId,
    ["ARMED", "CREDENTIALS_EXPIRED", "FAILED"],
    timeoutMs,
  );
  expect(plan.job.status, JSON.stringify(plan)).toBe("ARMED");
  expect(plan.job.credentials.expiresAt).toBe(Date.parse(LENT.expiration));
  const apply = await call(
    standalone,
    "POST",
    "/v1/stacks/lent/jobs",
    { kind: "apply", planId },
    REQUESTER,
  );
  expect(apply.status, JSON.stringify(apply.body)).toBe(201);
  const applied = await until(
    standalone,
    apply.body.job.id,
    ["SUCCEEDED", "FAILED", "PRECONDITION_FAILED", "TIMED_OUT"],
    timeoutMs,
  );
  expect(applied.job.status, JSON.stringify(applied)).toBe("SUCCEEDED");
  // The apply was the lending's one use: the slot is empty again.
  const after = await call(
    standalone,
    "GET",
    `/v1/plans/${planId}/approval`,
    undefined,
    APPROVER,
  );
  expect(after.body.credentials).toMatchObject([
    { slot: "prod", supplied: false },
  ]);
  return { plan, applied };
}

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

/** Through the dashboard: the development proxy's sign-in cookie, then the BFF under /api. */
async function dashboardSession(standalone: Standalone) {
  const origin = standalone.dashboardUrl as string;
  const login = await fetch(`${origin}/_dev/login?user=carol`, {
    redirect: "manual",
  });
  expect(login.status).toBe(303);
  const cookie = (login.headers.get("set-cookie") ?? "").split(
    ";",
  )[0] as string;
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        cookie,
        ...(body === undefined
          ? {}
          : { "content-type": "application/json", "x-seifert-csrf": "1" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      text,
      body: (text.startsWith("{") ? JSON.parse(text) : {}) as Answer,
    };
  };
}

/** The gated stack, approved by Carol through the dashboard (S10) instead of the API. */
async function planApproveApplyThroughDashboard(
  standalone: Standalone,
  timeoutMs: number,
) {
  const dashboard = await dashboardSession(standalone);
  const submitted = await call(
    standalone,
    "POST",
    "/v1/stacks/gated/jobs",
    { kind: "plan", variables: { message: "dashboard" } },
    REQUESTER,
  );
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
  const jobId = submitted.body.job.id;
  const end = Date.now() + timeoutMs;
  let planId: string | undefined;
  for (;;) {
    const job = (await dashboard("GET", `/api/v1/jobs/${jobId}`)).body;
    if (job.job?.gate?.stages?.owners !== undefined) {
      planId = job.job.planId;
      break;
    }
    if (
      ["FAILED", "PRECONDITION_FAILED"].includes(job.job?.status) ||
      Date.now() > end
    )
      throw new Error(
        `job ${jobId} did not reach the gate: ${JSON.stringify(job)}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const me = await dashboard("GET", "/api/v1/me");
  expect(me.body.principal).toMatchObject({
    canonicalId: "email:carol@example.com",
    actor: "human",
  });
  const queue = await dashboard("GET", "/api/v1/me/queue");
  expect(queue.body.approvals.map((a: Answer) => a.planId)).toEqual([planId]);
  const shown = await dashboard("GET", `/api/v1/plans/${planId}/approval`);
  const decision = {
    decision: "approve",
    obligations: ["owners"],
    planSha256: shown.body.plan.sha256,
    fingerprints: {
      owners: shown.body.plan.obligationFingerprints.owners ?? null,
    },
  };
  // A forged assertion from the client is dropped by the proxy; a Bearer token is refused.
  const bearer = await fetch(`${standalone.dashboardUrl}/api/v1/me`, {
    headers: {
      authorization: `Bearer ${await token()}`,
      "x-seifert-dev-assertion": "x.y.z",
    },
  });
  expect(bearer.status).toBe(401);
  const stale = await dashboard("POST", `/api/v1/plans/${planId}/decisions`, {
    ...decision,
    planSha256: "0".repeat(64),
  });
  expect(stale.status).toBe(409);
  const approved = await dashboard(
    "POST",
    `/api/v1/plans/${planId}/decisions`,
    decision,
  );
  expect(approved.status, JSON.stringify(approved.body)).toBe(201);
  expect(approved.body.evaluation.state).toBe("met");
  const plan = await until(standalone, jobId, ["ARMED", "FAILED"], timeoutMs);
  expect(plan.job.status).toBe("ARMED");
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
  return { plan, applied, dashboard };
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

  it("serves the dashboard behind the development proxy and approves through it (daemon-free)", async () => {
    const state = await stateDirectory();
    const journals = openStore({ path: join(state, "store.sqlite") });
    const executor = new ScriptedExecutor(
      (jobId) => journals.runnerJournal(jobId),
      reportingRunner(),
    );
    const ui = join(state, "ui");
    await mkdir(join(ui, "assets"), { recursive: true });
    await writeFile(
      join(ui, "index.html"),
      "<!doctype html><title>Seifert</title>",
    );
    const standalone = await startStandalone({
      deployment: deploymentOf(state, undefined, undefined, true),
      registry,
      terraformVersion: "1.15.8",
      environment: { SEIFERT_TEST_VAULT_KEY: KEY },
      executors: { local: executor },
      dashboardAssets: ui,
    });
    try {
      expect(standalone.dashboardUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
      // Signed out: the proxy sends a page navigation to its sign-in page.
      const out = await fetch(`${standalone.dashboardUrl}/`, {
        redirect: "manual",
      });
      expect(out.status).toBe(303);
      expect(out.headers.get("location")).toBe("/_dev/login");
      await putStack(standalone, "approved", "gated");
      const { applied, dashboard } = await planApproveApplyThroughDashboard(
        standalone,
        10_000,
      );
      expect(applied.runner.reports.apply?.status).toBe("SUCCEEDED");
      const shell = await dashboard("GET", "/stacks/gated");
      expect(shell.status).toBe(200);
      expect(shell.text).toContain("<title>Seifert</title>");
      expect(shell.headers.get("content-security-policy")).toMatch(
        /frame-ancestors 'none'/,
      );
    } finally {
      await standalone.close();
    }
  });

  it("refuses the dev users without the dev preset and the dashboard role without its port", async () => {
    const state = await stateDirectory();
    const v = deploymentOf(state, undefined, undefined, true);
    const { proxyAuth: _p, ...withoutProxy } = v;
    expect(
      validateDeployment({
        ...withoutProxy,
        proxyAuth: {
          preset: "pomerium",
          audience: "seifert.example.com",
          grants: [
            {
              claim: "email",
              value: "a@example.com",
              stacks: ["*all"],
              scopes: ["stack:read"],
            },
          ],
        },
      } as never).map((i) => i.path),
    ).toContain("platform.config.dashboard.devUsers");
    // The chat room needs the development proxy's users and the local events notifier.
    const config = v.platform.config as { dashboard: Record<string, unknown> };
    const { notifier: _n, ...withoutNotifier } = v;
    expect(
      validateDeployment({
        ...withoutNotifier,
        platform: {
          ...v.platform,
          config: { ...config, dashboard: { ...config.dashboard, chat: true } },
        },
      } as never).map((i) => i.path),
    ).toContain("platform.config.dashboard.chat");
  });

  it("lends credentials to a slot, arms on them and deletes them after the apply (daemon-free)", async () => {
    const state = await stateDirectory();
    const sts = await fakeSts();
    const journals = openStore({ path: join(state, "store.sqlite") });
    const executor = new ScriptedExecutor(
      (jobId) => journals.runnerJournal(jobId),
      reportingRunner(),
    );
    const standalone = await startStandalone({
      deployment: deploymentOf(state, undefined, sts.url),
      registry: lentRegistry,
      terraformVersion: "1.15.8",
      environment: { SEIFERT_TEST_VAULT_KEY: KEY },
      executors: { local: executor },
    });
    try {
      await putStack(standalone, "lent", "lent");
      const { applied } = await planLendApply(standalone, 10_000);
      expect(applied.runner.reports.apply?.status).toBe("SUCCEEDED");
      expect(sts.seen).toEqual([LENT.accessKeyId]);
    } finally {
      await standalone.close();
      sts.close();
    }
  });

  it("asks a managed reviewer while a human decides, arms on both and applies (daemon-free, S11a)", async () => {
    const state = await stateDirectory();
    const journals = openStore({ path: join(state, "store.sqlite") });
    const blob = fsBlobStore({ root: join(state, "blob") });
    // The scripted runner writes the plan JSON a review bundle is built from, as the runner does.
    const planned = reportingRunner({
      plan: {
        summary: {
          create: 1,
          update: 0,
          delete: 0,
          replace: 0,
          forget: 0,
          read: 0,
          noOp: 0,
          changes: 1,
          destroyed: 0,
          types: ["terraform_data"],
        },
      },
    });
    const script: RunnerScript = async (job, journal, signal) => {
      if (job.phase === "plan" && job.planId)
        await blob.put(
          planBlobKey(job.planId, "plan.json"),
          new TextEncoder().encode(
            JSON.stringify({
              format_version: "1.2",
              resource_changes: [
                {
                  address: "terraform_data.demo",
                  mode: "managed",
                  type: "terraform_data",
                  name: "demo",
                  provider_name: "terraform.io/builtin/terraform",
                  change: {
                    actions: ["create"],
                    before: null,
                    after: { input: "reviewed" },
                    after_unknown: { id: true, output: true },
                    before_sensitive: false,
                    after_sensitive: {},
                  },
                },
              ],
              configuration: { root_module: {} },
            }),
          ),
          { contentType: "application/json" },
        );
      await planned(job, journal, signal);
    };
    const executor = new ScriptedExecutor(
      (jobId) => journals.runnerJournal(jobId),
      script,
    );
    const server = await reviewerServer();
    // Without a record (or with the set unknown), the registry naming the reviewer is refused.
    await expect(
      startStandalone({
        deployment: deploymentOf(state, undefined, undefined, false, {
          url: server.url,
        }),
        registry: reviewedRegistry,
        terraformVersion: "1.15.8",
        environment: {
          SEIFERT_TEST_VAULT_KEY: KEY,
          SEIFERT_TEST_SIGNER_JWK: SIGNER_JWK,
        },
        executors: { local: executor },
      }),
    ).rejects.toThrow(
      /reviewers\.scripted\.config\.evaluation: has no evaluation record/,
    );
    const evaluated = await evaluatedDeployment(state, server);
    expect(validateDeployment(evaluated.deployment)).toEqual([]);
    server.reviewed.length = 0;
    const standalone = await startStandalone({
      deployment: evaluated.deployment,
      registry: reviewedRegistry,
      terraformVersion: "1.15.8",
      environment: {
        SEIFERT_TEST_VAULT_KEY: KEY,
        SEIFERT_TEST_SIGNER_JWK: SIGNER_JWK,
      },
      executors: { local: executor },
      reviewerEvaluationSet: evaluated.evalSet,
    });
    try {
      // Seifert's request-signing keys are public (S11a), for reviewers to verify with.
      const keys = await fetch(`${standalone.url}/v1/keys`);
      expect(await keys.json()).toEqual(SIGNER.publicJwks);
      // A verdict for an attempt nobody was sent is refused, and nothing is recorded.
      const stray = await fetch(
        `${standalone.url}/v1/plans/nope/reviews/scripted`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ verdict: "a.b.c" }),
        },
      );
      expect(stray.status).toBe(404);
      await putStack(standalone, "reviewed", "reviewed");
      const { applied, plan } = await planReviewApply(standalone, 10_000);
      expect(applied.runner.reports.apply?.status).toBe("SUCCEEDED");
      expect(server.reviewed).toEqual([plan.job.planId]);
    } finally {
      await standalone.close();
      server.close();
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
      const sts = await fakeSts();
      const reviewer = await reviewerServer();
      const evaluated = await evaluatedDeployment(state, reviewer, {
        runner: { bundle, mirror },
        sts: sts.url,
        dashboard: true,
      });
      reviewer.reviewed.length = 0;
      const standalone = await startStandalone({
        deployment: evaluated.deployment,
        reviewerEvaluationSet: evaluated.evalSet,
        registry: reviewedRegistry,
        terraformVersion: execFileSync(
          TERRAFORM as string,
          ["version", "-json"],
          {
            encoding: "utf8",
          },
        ).match(/"terraform_version":\s*"([^"]+)"/)?.[1] as string,
        environment: {
          SEIFERT_TEST_VAULT_KEY: KEY,
          SEIFERT_TEST_SIGNER_JWK: SIGNER_JWK,
        },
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
        // The gated stack again, approved through the dashboard's BFF with a proxy assertion (S10).
        await putStack(standalone, "dashboard", "gated");
        const viaDashboard = await planApproveApplyThroughDashboard(
          standalone,
          120_000,
        ).catch((error) => {
          throw new Error(`${error.message}\n${lines.join("\n")}`);
        });
        expect(viaDashboard.applied.runner.reports.apply?.status).toBe(
          "SUCCEEDED",
        );
        // The plan viewer reads the real plan JSON, and the job's log is served in pages.
        const changes = await viaDashboard.dashboard(
          "GET",
          `/api/v1/plans/${viaDashboard.plan.job.planId}/changes`,
        );
        expect(changes.status, changes.text).toBe(200);
        expect(changes.body.total).toBeGreaterThan(0);
        // The lent stack: the real runner serves the decrypted slot on its loopback IMDS endpoint.
        await putStack(standalone, "lent", "lent");
        const lent = await planLendApply(standalone, 120_000).catch((error) => {
          throw new Error(`${error.message}\n${lines.join("\n")}`);
        });
        expect(
          lent.applied.runner.progress.map((p: { step: string }) => p.step),
        ).toContain("credentials");
        expect(lines.join("\n")).not.toContain(LENT.secretAccessKey);
        const lentState = await fetch(`${standalone.servicesUrl}/_state/lent`);
        expect(
          (
            (await lentState.json()) as {
              outputs: { message: { value: string } };
            }
          ).outputs.message.value,
        ).toBe("lent");
        // The reviewed stack (S11a): the managed reviewer reads the real plan JSON's bundle and
        // approves beside a human; then the apply runs.
        await putStack(standalone, "reviewed", "reviewed");
        const reviewed = await planReviewApply(standalone, 120_000).catch(
          (error) => {
            throw new Error(`${error.message}\n${lines.join("\n")}`);
          },
        );
        expect(reviewer.reviewed).toEqual([reviewed.plan.job.planId]);
        const reviewedState = await fetch(
          `${standalone.servicesUrl}/_state/reviewed`,
        );
        expect(
          (
            (await reviewedState.json()) as {
              outputs: { message: { value: string } };
            }
          ).outputs.message.value,
        ).toBe("reviewed");
      } finally {
        await standalone.close();
        sts.close();
        reviewer.close();
      }
    },
    180_000,
  );
});
