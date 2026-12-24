import { type JobRecord, parseAuthSettings } from "@moriyoshi/seifert-core";
import {
  approvalResponseSchema,
  cancelResponseSchema,
  createApiApp,
  createAuthenticator,
  decisionResponseSchema,
  errorResponseSchema,
  jobDetailResponseSchema,
  jobResponseSchema,
  queueResponseSchema,
} from "@moriyoshi/seifert-http";
import { beforeAll, describe, expect, it } from "vitest";
import { MemoryOrchestrator } from "./orchestrator-contract.js";
import { HEAD_SHA, stackEntry, workflowWorld } from "./workflow-world.js";

const ISS = "https://token.actions.githubusercontent.com";
const NOW = 1_800_000_000;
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
async function token(claims: Record<string, unknown>): Promise<string> {
  const enc = (v: unknown) =>
    b64url(new TextEncoder().encode(JSON.stringify(v)));
  const input = `${enc({ alg: "ES256", kid: "k1", typ: "JWT" })}.${enc({
    iss: ISS,
    aud: "seifert",
    sub: "repo:org/infra:ref:refs/heads/main",
    repository_id: "123",
    iat: NOW - 10,
    exp: NOW + 300,
    ...claims,
  })}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key.privateKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

function api(
  options: {
    stacks?: NonNullable<Parameters<typeof workflowWorld>[0]>["stacks"];
    failStart?: boolean;
  } = {},
) {
  const w = workflowWorld(
    options.stacks ? { stacks: options.stacks } : undefined,
  );
  const orchestrator = new MemoryOrchestrator();
  if (options.failStart)
    orchestrator.start = async () => {
      throw new Error("down");
    };
  const authenticate = createAuthenticator({
    entry: "api",
    now: () => NOW,
    settings: parseAuthSettings({
      issuers: [
        {
          preset: "github-actions",
          issuer: ISS,
          audience: "seifert",
          algorithms: ["ES256"],
          jwks: { keys: [jwk] },
          actors: [
            { claim: "actor_type", value: "human", actor: "human" },
            { claim: "iss", value: ISS, actor: "workload" },
          ],
          grants: [
            {
              claim: "repository_id",
              value: "123",
              stacks: ["gated"],
              scopes: ["plan:approve"],
            },
            {
              claim: "repository_id",
              value: "555",
              stacks: ["gated"],
              scopes: ["plan:approve", "apply:create"],
            },
            {
              claim: "repository_id",
              value: "123",
              stacks: ["net", "strict", "gated"],
              scopes: ["plan:create", "apply:create", "job:cancel"],
            },
            {
              claim: "repository_id",
              value: "999",
              stacks: ["net"],
              scopes: ["stack:read"],
            },
            {
              claim: "repository_id",
              value: "777",
              stacks: ["*all"],
              scopes: ["stack:unlock", "stack:read"],
            },
          ],
        },
      ],
    }),
  });
  const app = createApiApp({
    authenticate,
    scheduler: w.scheduler,
    store: w.store,
    stacks: (name) => w.registry.get(name),
    orchestrator,
    clock: w.clock,
  });
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    claims: Record<string, unknown> = {},
  ) => {
    const response = await app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${await token(claims)}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as never };
  };
  return { ...w, app, orchestrator, call };
}

const errorOf = (body: unknown) => errorResponseSchema.parse(body).error;

describe("the API", () => {
  it("submits a plan job, pins its source and starts its workflow", async () => {
    const a = api();
    const { status, body } = await a.call("POST", "/v1/stacks/net/jobs", {
      kind: "plan",
      ref: "refs/heads/main",
      variables: { image_tag: "v1" },
      timeout: "10m",
    });
    expect(status).toBe(201);
    const { job } = jobResponseSchema.parse(body);
    expect(job).toMatchObject({
      stack: "net",
      kind: "plan",
      status: "QUEUED",
      sha: HEAD_SHA,
      timeoutMs: 600_000,
      requester: { canonicalId: "gha:repo/123", actor: "workload" },
    });
    expect(a.orchestrator.workflows.get(job.id)?.state).toBe("running");
    // The API shows no runner inputs and no idempotency digests.
    expect(Object.keys(job)).not.toContain("run");
  });

  it("refuses what the registry does not allow, naming the setting", async () => {
    const a = api();
    const bad = await a.call("POST", "/v1/stacks/net/jobs", {
      kind: "plan",
      ref: "refs/heads/main",
      variables: { image_tag: "latest", other: 1 },
    });
    expect(bad.status).toBe(400);
    expect(
      errorOf(bad.body)
        .issues?.map((i) => i.path)
        .sort(),
    ).toEqual(["variables.image_tag", "variables.other"]);
    const unknownField = await a.call("POST", "/v1/stacks/net/jobs", {
      kind: "plan",
      path: "../elsewhere",
    });
    expect(unknownField.status).toBe(400);
    const timeout = await a.call("POST", "/v1/stacks/net/jobs", {
      kind: "plan",
      timeout: "soon",
    });
    expect(errorOf(timeout.body).issues?.[0]?.path).toBe("timeout");
    const missing = await a.call("POST", "/v1/stacks/nope/jobs", {
      kind: "plan",
    });
    expect(missing.status).toBe(403);
  });

  it("answers 401 without a valid token and 403 when no grant allows the request", async () => {
    const a = api();
    const anonymous = await a.app.request("/v1/stacks/net/queue");
    expect(anonymous.status).toBe(401);
    const readOnly = await a.call(
      "POST",
      "/v1/stacks/net/jobs",
      { kind: "plan" },
      {},
      { repository_id: "999" },
    );
    expect(readOnly.status).toBe(403);
    expect(errorOf(readOnly.body)).toMatchObject({
      code: "forbidden",
      message: "no grant allows plan:create on stack net",
    });
    const nobody = await a.call(
      "GET",
      "/v1/stacks/net/queue",
      undefined,
      {},
      {
        repository_id: "1",
      },
    );
    expect(nobody.status).toBe(403);
  });

  it("requires the stack's job tags and records them on the job", async () => {
    const a = api({
      stacks: {
        net: stackEntry({ preconditions: { requiredJobTags: ["change"] } }),
      },
    });
    const missing = await a.call("POST", "/v1/stacks/net/jobs", {
      kind: "plan",
      ref: "refs/heads/main",
      tags: { __proto__x: "y" },
    });
    expect(missing.status).toBe(400);
    expect(errorOf(missing.body).issues?.map((i) => i.path)).toEqual([
      "tags.__proto__x",
      "tags.change",
    ]);
    const tagged = await a.call("POST", "/v1/stacks/net/jobs", {
      kind: "plan",
      ref: "refs/heads/main",
      tags: { change: "CHG-42" },
    });
    expect(tagged.status).toBe(201);
    expect(jobResponseSchema.parse(tagged.body).job.tags).toEqual({
      change: "CHG-42",
    });
  });

  it("refuses applies of stacks with credential slots until S8", async () => {
    const a = api({
      stacks: {
        net: stackEntry(),
        strict: stackEntry({
          credentials: { slots: [{ id: "prod" }] },
        }),
      },
    });
    const slots = await a.call("POST", "/v1/stacks/strict/jobs", {
      kind: "auto",
    });
    expect(slots.status).toBe(422);
    expect(errorOf(slots.body).issues?.[0]?.path).toBe(
      "stacks.strict.credentials.slots",
    );
  });

  it("records approvals bound to the plan, refuses the requester and stale bindings, and arms the plan", async () => {
    const a = api({
      stacks: {
        net: stackEntry(),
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
        }),
      },
    });
    const human = { actor_type: "human" };
    const submitted = await a.call(
      "POST",
      "/v1/stacks/gated/jobs",
      { kind: "plan", ref: "refs/heads/main" },
      {},
      human,
    );
    expect(submitted.status).toBe(201);
    const jobId = jobResponseSchema.parse(submitted.body).job.id;
    // Drive the workflow to the gate's wait (the memory orchestrator runs nothing).
    let state = await a.workflow.prepare({ jobId });
    state = await a.workflow.waitForLease(state);
    state = await a.workflow.beforeRun(state);
    state = await a.workflow.launch(state);
    await new Promise((resolve) => setTimeout(resolve, 0));
    state = await a.workflow.finalize({
      ...state,
      failure: { error: "Seifert.RunnerStopped" },
    });
    state = await a.workflow.gate(state);
    expect(state.next).toBe("gateWait");
    const token = await a.orchestrator.openGate(jobId);
    await a.workflow.gateWait(state, { taskToken: token });
    const planId = (await a.store.getJob(jobId))?.planId as string;

    const shown = await a.call(
      "GET",
      `/v1/plans/${planId}/approval`,
      undefined,
      {},
      human,
    );
    expect(shown.status).toBe(200);
    const view = approvalResponseSchema.parse(shown.body);
    expect(view.evaluation?.state).toBe("pending");
    expect(view.job.status).toBe("AWAITING_APPROVAL");
    const body = {
      decision: "approve",
      obligations: ["platform"],
      planSha256: view.plan.sha256,
      fingerprints: {
        platform: view.plan.obligationFingerprints.platform ?? null,
      },
    };
    const own = await a.call(
      "POST",
      `/v1/plans/${planId}/decisions`,
      body,
      {},
      human,
    );
    expect(own.status).toBe(403);
    expect(errorOf(own.body).issues?.[0]?.message).toMatch(
      /separation of duties/,
    );
    const reader = await a.call(
      "POST",
      `/v1/plans/${planId}/decisions`,
      body,
      {},
      {
        repository_id: "999",
      },
    );
    expect(reader.status).toBe(403);
    const approver = { repository_id: "555", ...human };
    const wrong = await a.call(
      "POST",
      `/v1/plans/${planId}/decisions`,
      { ...body, planSha256: "0".repeat(64) },
      {},
      approver,
    );
    expect(wrong.status).toBe(409);
    expect(errorOf(wrong.body).issues?.[0]?.path).toBe("planSha256");
    const key = { "idempotency-key": "approve-1" };
    const approved = await a.call(
      "POST",
      `/v1/plans/${planId}/decisions`,
      body,
      key,
      approver,
    );
    expect(approved.status).toBe(201);
    const decided = decisionResponseSchema.parse(approved.body);
    expect(decided.evaluation.state).toBe("met");
    expect(decided.decision.principal.canonicalId).toBe("gha:repo/555");
    expect(a.orchestrator.workflows.get(jobId)?.outcomes).toEqual([
      { decision: decided.decision.id },
    ]);
    const replay = await a.call(
      "POST",
      `/v1/plans/${planId}/decisions`,
      body,
      key,
      approver,
    );
    expect(replay.status).toBe(200);
    const reused = await a.call(
      "POST",
      `/v1/plans/${planId}/decisions`,
      { ...body, comment: "other" },
      key,
      approver,
    );
    expect(reused.status).toBe(422);
    // The gate runs again and arms the plan; its applies are accepted, decisions are not.
    await a.workflow.gate({ ...state, next: "gate" });
    expect((await a.store.getJob(jobId))?.status).toBe("ARMED");
    const withdraw = await a.call(
      "POST",
      `/v1/plans/${planId}/decisions`,
      { ...body, decision: "withdraw" },
      {},
      approver,
    );
    expect(withdraw.status).toBe(409);
    const apply = await a.call(
      "POST",
      "/v1/stacks/gated/jobs",
      { kind: "apply", planId },
      {},
      approver,
    );
    expect(apply.status).toBe(201);
  });

  it("checks requireSourceShaClaim when it accepts an apply or auto job", async () => {
    const a = api({
      stacks: {
        net: stackEntry(),
        strict: stackEntry({ requireSourceShaClaim: true }),
      },
    });
    const other = await a.call(
      "POST",
      "/v1/stacks/strict/jobs",
      { kind: "auto", ref: "refs/heads/main" },
      {},
      { sha: "b".repeat(40) },
    );
    expect(other.status).toBe(403);
    expect(errorOf(other.body).message).toMatch(/requireSourceShaClaim/);
    const same = await a.call(
      "POST",
      "/v1/stacks/strict/jobs",
      { kind: "auto", ref: "refs/heads/main" },
      {},
      { sha: HEAD_SHA },
    );
    expect(same.status).toBe(201);
    // Plans are not bound to the claim.
    const plan = await a.call("POST", "/v1/stacks/strict/jobs", {
      kind: "plan",
      ref: "refs/heads/main",
    });
    expect(plan.status).toBe(201);
  });

  it("replays a submission with the same Idempotency-Key and refuses the key for another request", async () => {
    const a = api();
    const headers = { "idempotency-key": "ci-run-42" };
    const first = await a.call(
      "POST",
      "/v1/stacks/net/jobs",
      { kind: "plan", ref: "refs/heads/main" },
      headers,
    );
    const again = await a.call(
      "POST",
      "/v1/stacks/net/jobs",
      { kind: "plan", ref: "refs/heads/main" },
      headers,
    );
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(jobResponseSchema.parse(again.body).job.id).toBe(
      jobResponseSchema.parse(first.body).job.id,
    );
    const other = await a.call(
      "POST",
      "/v1/stacks/net/jobs",
      { kind: "plan", ref: "refs/heads/dev" },
      headers,
    );
    expect(other.status).toBe(422);
    expect(errorOf(other.body).code).toBe("idempotency-key-reused");
    const malformed = await a.call(
      "POST",
      "/v1/stacks/net/jobs",
      { kind: "plan" },
      { "idempotency-key": "has space" },
    );
    expect(malformed.status).toBe(400);
  });

  it("cancels a job that waits at once, and a job that holds the lease through its workflow", async () => {
    const a = api();
    const submit = async () =>
      jobResponseSchema.parse(
        (
          await a.call("POST", "/v1/stacks/net/jobs", {
            kind: "plan",
            ref: "refs/heads/main",
          })
        ).body,
      ).job;
    const waiting = await submit();
    const cancelled = await a.call("POST", `/v1/jobs/${waiting.id}/cancel`, {
      reason: "not needed",
    });
    expect(cancelled.status).toBe(200);
    expect(cancelResponseSchema.parse(cancelled.body)).toMatchObject({
      cancelling: false,
      job: { status: "CANCELLED" },
    });
    expect(a.orchestrator.workflows.get(waiting.id)?.state).toBe("stopped");
    const again = await a.call("POST", `/v1/jobs/${waiting.id}/cancel`);
    expect(again.status).toBe(409);

    const running = await submit();
    await a.scheduler.acquire(running.id);
    const asked = await a.call("POST", `/v1/jobs/${running.id}/cancel`);
    expect(asked.status).toBe(202);
    expect(cancelResponseSchema.parse(asked.body)).toMatchObject({
      cancelling: true,
      job: { status: "STARTING" },
    });
    expect(
      ((await a.store.getJob(running.id)) as JobRecord).cancelRequested?.by,
    ).toBe("gha:repo/123");
    expect(a.orchestrator.workflows.get(running.id)?.state).toBe("running");
  });

  it("shows a job with its runner's records, and a stack's queue", async () => {
    const a = api();
    const { job } = jobResponseSchema.parse(
      (
        await a.call("POST", "/v1/stacks/net/jobs", {
          kind: "plan",
          ref: "refs/heads/main",
        })
      ).body,
    );
    await a.store
      .runnerJournal(job.id)
      .progress({ step: "init", message: "x" });
    const detail = await a.call("GET", `/v1/jobs/${job.id}`);
    expect(detail.status).toBe(200);
    expect(
      jobDetailResponseSchema.parse(detail.body).runner.progress[0]?.step,
    ).toBe("init");
    const queue = await a.call(
      "GET",
      "/v1/stacks/net/queue",
      undefined,
      {},
      { repository_id: "999" },
    );
    expect(
      queueResponseSchema.parse(queue.body).queue.map((e) => e.jobId),
    ).toEqual([job.id]);
    expect((await a.call("GET", "/v1/jobs/nope")).status).toBe(404);
  });

  it("runs the force-unlock job only for stack:unlock, and only when the stack needs attention", async () => {
    const a = api();
    const asNet = await a.call("POST", "/v1/stacks/net/unlock");
    expect(asNet.status).toBe(403);
    const unlocker = { repository_id: "777" };
    const notNeeded = await a.call(
      "POST",
      "/v1/stacks/net/unlock",
      undefined,
      {},
      unlocker,
    );
    expect(notNeeded.status).toBe(409);
    await a.scheduler.markNeedsAttention("net", {
      jobId: "job-x",
      lockId: "lock-1",
    });
    const unlocked = await a.call(
      "POST",
      "/v1/stacks/net/unlock",
      { reason: "after review" },
      {},
      unlocker,
    );
    expect(unlocked.status).toBe(201);
    const { job } = jobResponseSchema.parse(unlocked.body);
    expect(job.kind).toBe("unlock");
    expect(a.orchestrator.workflows.get(job.id)?.state).toBe("running");
    const pending = await a.call(
      "POST",
      "/v1/stacks/net/unlock",
      undefined,
      {},
      unlocker,
    );
    expect(pending.status).toBe(409);
  });

  it("cancels a job whose workflow cannot start, and keeps it for a retry with a key", async () => {
    const a = api({ failStart: true });
    const lost = await a.call("POST", "/v1/stacks/net/jobs", {
      kind: "plan",
      ref: "refs/heads/main",
    });
    expect(lost.status).toBe(503);
    const jobId = errorOf(lost.body).jobId as string;
    expect((await a.store.getJob(jobId))?.status).toBe("CANCELLED");
    const kept = await a.call(
      "POST",
      "/v1/stacks/net/jobs",
      { kind: "plan", ref: "refs/heads/main" },
      { "idempotency-key": "k-1" },
    );
    expect(kept.status).toBe(503);
    expect(
      (await a.store.getJob(errorOf(kept.body).jobId as string))?.status,
    ).toBe("QUEUED");
  });
});
