import {
  type BlobStore,
  CredentialVerificationError,
  type CredentialVerifier,
  parseAuthSettings,
  planBlobKey,
  SENSITIVE,
} from "@moriyoshi/seifert-core";
import {
  approvalResponseSchema,
  createApiApp,
  createAuthenticator,
  createDashboardApp,
  DASHBOARD_CSP,
  dropCodeResponseSchema,
  errorResponseSchema,
  jobResponseSchema,
  meResponseSchema,
  myQueueResponseSchema,
  planChangesResponseSchema,
  stacksResponseSchema,
} from "@moriyoshi/seifert-http";
import { beforeAll, describe, expect, it } from "vitest";
import { MemoryOrchestrator } from "./orchestrator-contract.js";
import { stackEntry, workflowWorld } from "./workflow-world.js";

const ISS = "https://token.actions.githubusercontent.com";
const IDP = "https://idp.example.com";
const HEADER = "x-test-assertion";
const ALICE_ARN = "arn:aws:sts::111111111111:assumed-role/Approver/alice";
let key: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };
beforeAll(async () => {
  key = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  jwk = {
    ...(await crypto.subtle.exportKey("jwk", key.publicKey)),
    kid: "k1",
  };
  delete jwk.key_ops;
  delete jwk.ext;
});
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
async function sign(claims: Record<string, unknown>): Promise<string> {
  const enc = (v: unknown) =>
    b64url(new TextEncoder().encode(JSON.stringify(v)));
  const input = `${enc({ alg: "ES256", kid: "k1", typ: "JWT" })}.${enc(claims)}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key.privateKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

class MemoryBlob implements BlobStore {
  readonly objects = new Map<string, Uint8Array>();
  async put(key: string, body: Uint8Array | ReadableStream<Uint8Array>) {
    const bytes =
      body instanceof Uint8Array
        ? body
        : new Uint8Array(await new Response(body).arrayBuffer());
    this.objects.set(key, bytes);
    return {
      key,
      sha256: "0".repeat(64),
      size: bytes.length,
      contentType: "application/json",
    };
  }
  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return {
      key,
      size: bytes.length,
      sha256: "0".repeat(64),
      contentType: "application/json",
      body: new Response(bytes as BodyInit).body as ReadableStream<Uint8Array>,
    };
  }
  async head() {
    return null;
  }
}

function fakeVerifier(): CredentialVerifier {
  return {
    async callerIdentity(credentials) {
      if (credentials.accessKeyId === "ASIAALICEALICEALICE0")
        return { account: "111111111111", arn: ALICE_ARN };
      throw new CredentialVerificationError("InvalidClientTokenId", "no");
    },
    async assumeRole() {},
  };
}

/** `principals`: the `prod` slot's mapping (alice's own ARN by default). */
function dashboard(
  principals: Record<string, string[]> = {
    "email:alice@example.com": [ALICE_ARN],
  },
) {
  const w = workflowWorld({
    stacks: {
      gated: stackEntry({
        approval: {
          stages: [
            {
              name: "owners",
              obligations: [
                { id: "platform", scope: "all", require: { human: 1 } },
              ],
            },
          ],
        },
        credentials: {
          slots: [
            {
              id: "prod",
              accountId: "111111111111",
              mode: "direct",
              suppliedBy: { obligations: ["platform"] },
              principalBinding: { type: "mapping", principals },
            },
          ],
        },
      }),
    },
  });
  const nowSec = () => Math.floor(w.clock.now() / 1000);
  const orchestrator = new MemoryOrchestrator();
  const blob = new MemoryBlob();
  const settings = parseAuthSettings({
    issuers: [
      {
        preset: "github-actions",
        issuer: ISS,
        audience: "seifert",
        algorithms: ["ES256"],
        jwks: { keys: [jwk] },
        grants: [
          {
            claim: "repository_id",
            value: "123",
            stacks: ["gated"],
            scopes: ["plan:create"],
          },
        ],
      },
    ],
    proxyAuth: {
      preset: "generic",
      header: HEADER,
      issuer: IDP,
      audience: "seifert-dashboard",
      jwks: { keys: [jwk] },
      algorithms: ["ES256"],
      assumeEmailVerified: true,
      canonicalId: { type: "email" },
      actors: [{ claim: "email", value: "alice@example.com", actor: "human" }],
      // Alice's groups come from the directory, not the assertion.
      directory: {
        type: "static",
        members: { "email:alice@example.com": ["platform"] },
      },
      grants: [
        {
          claim: "groups",
          value: "platform",
          stacks: ["*all"],
          scopes: [
            "plan:approve",
            "job:cancel",
            "credentials:supply",
            "stack:unlock",
          ],
        },
      ],
      recentAuth: { maxAgeSec: 600 },
    },
  });
  const common = {
    scheduler: w.scheduler,
    store: w.store,
    stacks: (name: string) => w.registry.get(name),
    stackNames: () => [...w.registry.keys()],
    orchestrator,
    clock: w.clock,
    vault: w.vault,
    verifier: fakeVerifier(),
    blob,
  };
  const app = createDashboardApp({
    ...common,
    authenticate: createAuthenticator({
      entry: "dashboard",
      settings,
      now: nowSec,
    }),
    ...(settings.proxyAuth?.recentAuth
      ? { recentAuth: settings.proxyAuth.recentAuth }
      : {}),
    assets: {
      async get(path) {
        const files: Record<string, string> = {
          "index.html": "<!doctype html><title>Seifert</title>",
          "assets/app-abc.js": "console.log(1)",
        };
        const text = files[path];
        return text === undefined
          ? null
          : {
              body: new TextEncoder().encode(text),
              contentType: path.endsWith(".js")
                ? "text/javascript"
                : "text/html",
            };
      },
    },
  });
  const api = createApiApp({
    ...common,
    authenticate: createAuthenticator({ entry: "api", settings, now: nowSec }),
  });
  /** Alice through the proxy, signed in `signedInAgo` seconds ago. */
  const assertion = (signedInAgo = 60, extra: Record<string, unknown> = {}) =>
    sign({
      iss: IDP,
      aud: "seifert-dashboard",
      sub: "alice",
      email: "alice@example.com",
      iat: nowSec(),
      exp: nowSec() + 120,
      auth_time: nowSec() - signedInAgo,
      ...extra,
    });
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    options: {
      csrf?: boolean;
      signedInAgo?: number;
      headers?: Record<string, string>;
    } = {},
  ) => {
    const response = await app.request(path, {
      method,
      headers: {
        [HEADER]: await assertion(options.signedInAgo),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(options.csrf === false ? {} : { "x-seifert-csrf": "1" }),
        ...options.headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      text,
      body: (text.startsWith("{") ? JSON.parse(text) : undefined) as never,
    };
  };
  /** A plan of `gated` waiting for approval, submitted by the CI workload. */
  async function plan() {
    const token = await sign({
      iss: ISS,
      aud: "seifert",
      sub: "repo:org/infra:ref:refs/heads/main",
      repository_id: "123",
      iat: nowSec() - 10,
      exp: nowSec() + 300,
    });
    const submitted = await api.request("/v1/stacks/gated/jobs", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "plan", ref: "refs/heads/main" }),
    });
    expect(submitted.status).toBe(201);
    const jobId = jobResponseSchema.parse(await submitted.json()).job.id;
    let state = await w.workflow.prepare({ jobId });
    state = await w.workflow.waitForLease(state);
    state = await w.workflow.beforeRun(state);
    state = await w.workflow.launch(state);
    await new Promise((resolve) => setTimeout(resolve, 0));
    state = await w.workflow.finalize({
      ...state,
      failure: { error: "Seifert.RunnerStopped" },
    });
    state = await w.workflow.gate(state);
    const taskToken = await orchestrator.openGate(jobId);
    await w.workflow.gateWait(state, { taskToken });
    const planId = (await w.store.getJob(jobId))?.planId as string;
    return { jobId, planId };
  }
  return { ...w, app, api, call, blob, plan, assertion };
}

const errorOf = (body: unknown) => errorResponseSchema.parse(body).error;

describe("the dashboard BFF", () => {
  it("serves the shell and assets only through the proxy, with a strict CSP and no CORS", async () => {
    const d = dashboard();
    const none = await d.app.request("/");
    expect(none.status).toBe(401);
    expect(none.headers.get("content-security-policy")).toBe(DASHBOARD_CSP);
    const shell = await d.call("GET", "/stacks/gated");
    expect(shell.status).toBe(200);
    expect(shell.text).toContain("<title>Seifert</title>");
    expect(shell.headers.get("cache-control")).toBe("no-store");
    expect(shell.headers.get("content-security-policy")).toMatch(
      /frame-ancestors 'none'/,
    );
    expect(shell.headers.get("access-control-allow-origin")).toBeNull();
    const js = await d.call("GET", "/assets/app-abc.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript");
    expect((await d.call("GET", "/assets/missing.js")).status).toBe(404);
    expect((await d.call("GET", "/favicon.ico")).status).toBe(404);
    // The dashboard's own fallback under /api is not cached either.
    const unknown = await d.call("GET", "/api/nothing-here");
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("cache-control")).toBe("no-store");
    // API answers are never cached by the browser.
    const me = await d.call("GET", "/api/v1/me");
    expect(me.headers.get("cache-control")).toBe("no-store");
    // A Bearer token is refused even beside a valid assertion.
    const bearer = await d.call("GET", "/api/v1/me", undefined, {
      headers: { authorization: "Bearer x.y.z" },
    });
    expect(bearer.status).toBe(401);
  });

  it("shows the principal with the groups the directory resolved, and the stacks", async () => {
    const d = dashboard();
    const me = meResponseSchema.parse((await d.call("GET", "/api/v1/me")).body);
    expect(me.principal).toMatchObject({
      canonicalId: "email:alice@example.com",
      actor: "human",
      kind: "proxy",
      resolvedClaims: ["groups"],
    });
    expect(me.stacks).toEqual(["gated"]);
    expect(me.recentAuth).toMatchObject({ required: true, ok: true });
    const stale = meResponseSchema.parse(
      (await d.call("GET", "/api/v1/me", undefined, { signedInAgo: 3600 }))
        .body,
    );
    expect(stale.recentAuth.ok).toBe(false);
    const stacks = stacksResponseSchema.parse(
      (await d.call("GET", "/api/v1/stacks")).body,
    );
    expect(stacks.stacks.map((s) => s.name)).toEqual(["gated"]);
  });

  it("needs the CSRF header on writes and a recent sign-in to approve, binds the decision to the shown plan", async () => {
    const d = dashboard();
    const { planId, jobId } = await d.plan();
    const view = approvalResponseSchema.parse(
      (await d.call("GET", `/api/v1/plans/${planId}/approval`)).body,
    );
    const body = {
      decision: "approve",
      obligations: ["platform"],
      planSha256: view.plan.sha256,
      fingerprints: {
        platform: view.plan.obligationFingerprints.platform ?? null,
      },
    };
    const path = `/api/v1/plans/${planId}/decisions`;
    const noCsrf = await d.call("POST", path, body, { csrf: false });
    expect(noCsrf.status).toBe(403);
    expect(errorOf(noCsrf.body).code).toBe("csrf-required");
    const form = await d.app.request(path, {
      method: "POST",
      headers: {
        [HEADER]: await d.assertion(),
        "x-seifert-csrf": "1",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "decision=approve",
    });
    expect(form.status).toBe(403);
    const old = await d.call("POST", path, body, { signedInAgo: 3600 });
    expect(old.status).toBe(403);
    expect(errorOf(old.body).code).toBe("reauthentication-required");
    const wrong = await d.call("POST", path, {
      ...body,
      planSha256: "0".repeat(64),
    });
    expect(wrong.status).toBe(409);
    const ok = await d.call("POST", path, body);
    expect(ok.status).toBe(201);
    // Cancel needs a recent sign-in too.
    const cancel = await d.call(
      "POST",
      `/api/v1/jobs/${jobId}/cancel`,
      undefined,
      { signedInAgo: 3600 },
    );
    expect(errorOf(cancel.body).code).toBe("reauthentication-required");
  });

  it("lists what waits on the principal and masks sensitive values in the plan viewer", async () => {
    const d = dashboard();
    const { planId } = await d.plan();
    const queue = myQueueResponseSchema.parse(
      (await d.call("GET", "/api/v1/me/queue")).body,
    );
    expect(queue.approvals).toEqual([
      expect.objectContaining({ planId, obligations: ["platform"] }),
    ]);
    expect(queue.credentials).toEqual([
      expect.objectContaining({ planId, slot: "prod" }),
    ]);
    const missing = await d.call("GET", `/api/v1/plans/${planId}/changes`);
    expect(missing.status).toBe(404);
    await d.blob.put(
      planBlobKey(planId, "plan.json"),
      new TextEncoder().encode(
        JSON.stringify({
          format_version: "1.2",
          terraform_version: "1.15.8",
          configuration: { root_module: {} },
          resource_changes: [
            {
              address: "module.db.aws_db_instance.main",
              module_address: "module.db",
              mode: "managed",
              type: "aws_db_instance",
              name: "main",
              provider_name: "registry.terraform.io/hashicorp/aws",
              change: {
                actions: ["update"],
                before: { password: "old-secret", size: 10, tags: ["a"] },
                after: { password: "new-secret", size: 20, tags: ["a"] },
                after_unknown: { arn: true },
                before_sensitive: { password: true },
                after_sensitive: { password: true },
              },
            },
            {
              address: "aws_s3_bucket.logs",
              mode: "managed",
              type: "aws_s3_bucket",
              name: "logs",
              provider_name: "registry.terraform.io/hashicorp/aws",
              change: { actions: ["no-op"], before: {}, after: {} },
            },
          ],
        }),
      ),
    );
    const changes = await d.call("GET", `/api/v1/plans/${planId}/changes`);
    expect(changes.status).toBe(200);
    expect(changes.text).not.toContain("secret");
    const page = planChangesResponseSchema.parse(changes.body);
    expect(page.total).toBe(1);
    expect(page.changes[0]).toMatchObject({
      module: "module.db",
      kind: "update",
      before: { password: SENSITIVE, size: 10 },
      after: { password: SENSITIVE, size: 20, arn: "(known after apply)" },
    });
  });

  it("offers no slot, drop code or lending to a principal the slot's binding cannot map a caller to", async () => {
    const d = dashboard({
      "email:bob@example.com": [
        "arn:aws:sts::111111111111:assumed-role/Approver/bob",
      ],
    });
    const { planId } = await d.plan();
    const queue = myQueueResponseSchema.parse(
      (await d.call("GET", "/api/v1/me/queue")).body,
    );
    expect(queue.approvals).toEqual([
      expect.objectContaining({ planId, obligations: ["platform"] }),
    ]);
    expect(queue.credentials).toEqual([]);
    const issued = await d.call("POST", `/api/v1/plans/${planId}/drop-codes`, {
      slot: "prod",
    });
    expect(issued.status).toBe(403);
    expect(errorOf(issued.body).issues?.[0]?.message).toMatch(
      /principal binding maps no caller to email:alice@example\.com/,
    );
    const lent = await d.call("POST", `/api/v1/plans/${planId}/credentials`, {
      slot: "prod",
      credentials: {
        accessKeyId: "ASIAALICEALICEALICE0",
        secretAccessKey: "s".repeat(40),
        sessionToken: "t".repeat(200),
        expiration: new Date(d.clock.now() + 2 * 3_600_000).toISOString(),
      },
    });
    expect(lent.status).toBe(403);
    expect(errorOf(lent.body).issues?.[0]?.message).toMatch(
      /principal binding/,
    );
    expect(
      await d.store.getCredential(planId, "prod", d.clock.now()),
    ).toBeNull();
  });

  it("issues a single-use drop code the CLI redeems with credentials bound to the same principal", async () => {
    const d = dashboard();
    const { planId } = await d.plan();
    const issued = await d.call("POST", `/api/v1/plans/${planId}/drop-codes`, {
      slot: "prod",
    });
    expect(issued.status).toBe(201);
    expect(issued.headers.get("cache-control")).toBe("no-store");
    const { code, command } = dropCodeResponseSchema.parse(issued.body);
    expect(command).toBe(`seifert lend --drop-code ${code}`);
    // The code is never stored, only its hash.
    expect(JSON.stringify([...d.store.dropCodes.values()])).not.toContain(code);
    // The API does not issue codes, and the dashboard does not redeem them.
    expect(
      (
        await d.call("POST", "/api/v1/drop-codes/redeem", {
          code,
          credentials: {},
        })
      ).status,
    ).toBe(404);
    const now = d.clock.now();
    const credentials = (accessKeyId: string) => ({
      accessKeyId,
      secretAccessKey: "s".repeat(40),
      sessionToken: "t".repeat(200),
      expiration: new Date(now + 2 * 3_600_000).toISOString(),
    });
    const redeem = (body: unknown, headers: Record<string, string> = {}) =>
      d.api.request("/v1/drop-codes/redeem", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    expect(
      (
        await redeem(
          { code, credentials: credentials("ASIAALICEALICEALICE0") },
          { authorization: "Bearer x" },
        )
      ).status,
    ).toBe(400);
    const unknown = await redeem({
      code: `sdc_${"A".repeat(32)}`,
      credentials: credentials("ASIAALICEALICEALICE0"),
    });
    expect(unknown.status).toBe(403);
    const first = await redeem({
      code,
      credentials: credentials("ASIAALICEALICEALICE0"),
    });
    expect(first.status).toBe(201);
    expect(await d.store.getCredential(planId, "prod", now)).not.toBeNull();
    const again = await redeem({
      code,
      credentials: credentials("ASIAALICEALICEALICE0"),
    });
    expect(again.status).toBe(403);
  });
});
