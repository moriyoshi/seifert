import {
  REFERENCE_ENV,
  REFERENCE_SYSTEM_PROMPT,
  referenceReviewerSchema,
  VERDICT_JSON_SCHEMA,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";
import { anthropicBackend, FALLBACK_BETA } from "./anthropic.js";
import { serveReviewer } from "./http.js";
import { reviewerFromEnvironment } from "./lambda.js";
import { ReferenceReviewer } from "./review.js";
import {
  APPROVE_TEXT,
  callback,
  messageResponse,
  modelStub,
  REFERENCE,
  seifertSide,
  verdictKey,
} from "./test-support/fixtures.js";

async function setup(
  answers: (() => Response)[],
  options: { reference?: typeof REFERENCE; maxRetries?: number } = {},
) {
  const seifert = await seifertSide();
  const { key, keys } = await verdictKey();
  const model = modelStub(answers);
  const receiver = callback(keys);
  const reviewer = new ReferenceReviewer({
    name: "planreview",
    trust: { jwks: seifert.jwks },
    backend: anthropicBackend({
      config: options.reference ?? REFERENCE,
      apiKey: async () => "sk-test",
      baseURL: "http://model.invalid",
      fetch: model.fetch,
      maxRetries: options.maxRetries ?? 2,
    }),
    signer: key.signer,
    fetch: receiver.fetch,
    sleep: async () => {},
  });
  return { seifert, reviewer, model, receiver };
}

async function review(
  answers: (() => Response)[],
  options: Parameters<typeof setup>[1] & { expSec?: number } = {},
) {
  const s = await setup(answers, options);
  const request = await s.seifert.request(
    options.expSec
      ? { exp: Math.floor(Date.now() / 1000) + options.expSec }
      : {},
  );
  const accepted = await s.reviewer.accept(request.body);
  if (!accepted.ok) throw new Error(accepted.reason);
  const result = await accepted.run();
  return {
    ...s,
    request,
    result,
    outcome: await s.receiver.outcome(request.claims),
  };
}

describe("the reference reviewer", () => {
  it("approves through the SDK and signs a verdict carrying the request's IDs", async () => {
    const { model, outcome, result, receiver, request } = await review([
      () => messageResponse(APPROVE_TEXT),
    ]);
    expect(result).toMatchObject({ decision: "approve", delivered: true });
    expect(outcome.verdict.decision).toBe("approve");
    expect(outcome.abstain).toBeUndefined();
    expect(receiver.received[0]?.url).toBe(request.claims.callbackUrl);
    const jws = receiver.received[0]?.jws ?? "";
    const payload = JSON.parse(
      Buffer.from(jws.split(".")[1] as string, "base64url").toString(),
    );
    expect(payload).toMatchObject({
      planId: request.claims.planId,
      reviewer: "planreview",
      attemptKey: request.claims.attemptKey,
      bundleDigest: request.claims.bundleDigest,
    });
    // What the model was sent.
    const call = model.calls[0];
    expect(call?.url).toBe("http://model.invalid/v1/messages");
    // SDK 1.x sends the key as a bearer token to a custom base URL.
    expect(
      call?.headers.get("x-api-key") ?? call?.headers.get("authorization"),
    ).toMatch(/^(Bearer )?sk-test$/);
    expect(call?.body).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      system: [
        {
          type: "text",
          text: REFERENCE_SYSTEM_PROMPT,
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: request.bundle }] },
      ],
      output_config: {
        effort: "high",
        format: { type: "json_schema", schema: VERDICT_JSON_SCHEMA },
      },
    });
  });

  it("rejects", async () => {
    const { outcome } = await review([
      () =>
        messageResponse(
          JSON.stringify({
            decision: "reject",
            risk: "critical",
            rationale: "The database is destroyed without a final snapshot.",
            findings: [
              {
                severity: "critical",
                address: "aws_db_instance.main",
                message: "skip_final_snapshot is true",
              },
            ],
          }),
        ),
    ]);
    expect(outcome.verdict).toMatchObject({
      decision: "reject",
      findings: [{ address: "aws_db_instance.main" }],
    });
  });

  it.each([
    ["malformed JSON", () => messageResponse("{not json"), /not JSON/],
    [
      "fields out of schema",
      () =>
        messageResponse(
          JSON.stringify({
            decision: "yes",
            risk: "low",
            rationale: "x",
            findings: [],
            planId: "another",
          }),
        ),
      /out of schema/,
    ],
    [
      "a refusal",
      () =>
        messageResponse("", {
          content: [],
          stop_reason: "refusal",
          stop_details: {
            type: "refusal",
            category: "cyber",
            explanation: null,
          },
        }),
      /refusal: cyber/,
    ],
    [
      "max_tokens",
      () => messageResponse('{"decision":"appr', { stop_reason: "max_tokens" }),
      /max_tokens/,
    ],
  ])("abstains on %s", async (_name, answer, reason) => {
    const { outcome, result } = await review([answer]);
    expect(result.decision).toBe("abstain");
    expect(result.reason).toMatch(reason);
    // The reviewer's own abstention, signed and delivered.
    expect(outcome.verdict.decision).toBe("abstain");
    expect(outcome.abstain).toEqual({ reason: "reviewer" });
    expect(outcome.verdict.rationale).toMatch(reason);
  });

  it("lets the SDK retry a 429 and then approves", async () => {
    const { model, outcome } = await review([
      () =>
        Response.json(
          {
            type: "error",
            error: { type: "rate_limit_error", message: "slow" },
          },
          { status: 429, headers: { "retry-after-ms": "1" } },
        ),
      () => messageResponse(APPROVE_TEXT),
    ]);
    expect(model.calls).toHaveLength(2);
    expect(outcome.verdict.decision).toBe("approve");
  });

  it("abstains when 500s last beyond the review's deadline, and still delivers in time", async () => {
    const started = Date.now();
    const { outcome, result, model } = await review(
      [
        () =>
          Response.json(
            { type: "error", error: { type: "api_error", message: "down" } },
            { status: 500, headers: { "retry-after-ms": "50" } },
          ),
      ],
      // The model gets about a second: the deadline less the delivery reserve (15 s).
      { expSec: 16, maxRetries: 1000 },
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(model.calls.length).toBeGreaterThan(1);
    expect(result).toMatchObject({ decision: "abstain", delivered: true });
    expect(result.reason).toMatch(/deadline/);
    expect(outcome.verdict.decision).toBe("abstain");
  });

  it("refuses a request with a bad signature before any model call", async () => {
    const { seifert, reviewer, model } = await setup([
      () => messageResponse(APPROVE_TEXT),
    ]);
    const request = await seifert.request({}, { tamper: true });
    expect(await reviewer.accept(request.body)).toEqual({
      ok: false,
      reason: "bad signature",
    });
    const other = await seifert.request({ aud: "reviewer:other" });
    expect((await reviewer.accept(other.body)).ok).toBe(false);
    expect(model.calls).toHaveLength(0);
  });

  it("reviews a redelivered request once", async () => {
    const { seifert, reviewer, model, receiver } = await setup([
      () => messageResponse(APPROVE_TEXT),
    ]);
    const request = await seifert.request();
    const runs = await Promise.all(
      [1, 2].map(async () => {
        const accepted = await reviewer.accept(request.body);
        if (!accepted.ok) throw new Error(accepted.reason);
        return accepted.run();
      }),
    );
    expect(runs[0]).toEqual(runs[1]);
    expect(model.calls).toHaveLength(1);
    expect(receiver.received).toHaveLength(1);
  });

  it("asks for server-side fallbacks only when configured, and says when a fallback answered", async () => {
    const reference = referenceReviewerSchema.parse({
      backend: "anthropic",
      fallbacks: true,
    });
    const { model, outcome } = await review(
      [
        () =>
          messageResponse(APPROVE_TEXT, {
            model: "claude-opus-5",
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              iterations: [{ type: "message" }, { type: "fallback_message" }],
            },
          }),
      ],
      { reference },
    );
    expect(model.calls[0]?.headers.get("anthropic-beta")).toBe(FALLBACK_BETA);
    expect(model.calls[0]?.body.fallbacks).toBe("default");
    expect(outcome.verdict.decision).toBe("approve");
    expect(outcome.verdict.rationale).toMatch(
      /served by claude-opus-5 after claude-opus-5-5 declined/,
    );
  });

  it("streams the answer above 16000 output tokens and still reads stop_reason first", async () => {
    const sse = (events: Record<string, unknown>[]) =>
      new Response(
        events
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    const { model, outcome } = await review(
      [
        () =>
          sse([
            {
              type: "message_start",
              message: {
                id: "msg_s",
                type: "message",
                role: "assistant",
                model: "claude-opus-5-5",
                content: [],
                stop_reason: null,
                stop_sequence: null,
                stop_details: null,
                usage: { input_tokens: 5, output_tokens: 1 },
              },
            },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: APPROVE_TEXT },
            },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: {
                stop_reason: "end_turn",
                stop_sequence: null,
                stop_details: null,
              },
              usage: { output_tokens: 30 },
            },
            { type: "message_stop" },
          ]),
      ],
      {
        reference: referenceReviewerSchema.parse({
          backend: "anthropic",
          maxTokens: 32000,
        }),
      },
    );
    expect(model.calls[0]?.body).toMatchObject({
      stream: true,
      max_tokens: 32000,
    });
    expect(outcome.verdict.decision).toBe("approve");
  });

  it("refuses fallbacks outside the Claude API, and a test-only backend on Lambda", async () => {
    expect(
      referenceReviewerSchema.safeParse({ backend: "bedrock", fallbacks: true })
        .success,
    ).toBe(false);
    expect(referenceReviewerSchema.parse({ backend: "bedrock" }).model).toBe(
      "anthropic.claude-opus-5-5",
    );
    await expect(
      reviewerFromEnvironment({
        [REFERENCE_ENV.name]: "planreview",
        [REFERENCE_ENV.reference]: JSON.stringify({ backend: "claude-cli" }),
        AWS_REGION: "ap-northeast-1",
      }),
    ).rejects.toThrow(/test-only/);
  });

  it("builds from the function's environment, reading the API key from Secrets Manager", async () => {
    const seifert = await seifertSide();
    const { keys } = await verdictKey();
    const jwk = await (await import("./keys.js")).generateVerdictJwk();
    const pair = await (await import("./keys.js")).jwkVerdictKey(jwk);
    const seen: string[] = [];
    const fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const request = new Request(input, init);
      seen.push(`${request.method} ${new URL(request.url).host}`);
      if (
        request.headers.get("x-amz-target") === "secretsmanager.GetSecretValue"
      )
        return Response.json({ SecretString: "sk-from-secrets-manager" });
      if (request.url.endsWith("/v1/messages")) {
        expect(
          request.headers.get("x-api-key") ??
            request.headers.get("authorization"),
        ).toMatch(/^(Bearer )?sk-from-secrets-manager$/);
        return messageResponse(APPROVE_TEXT);
      }
      return new Response(null, { status: 202 });
    }) as typeof globalThis.fetch;
    const reviewer = await reviewerFromEnvironment(
      {
        [REFERENCE_ENV.name]: "planreview",
        [REFERENCE_ENV.reference]: JSON.stringify(REFERENCE),
        [REFERENCE_ENV.requestJwks]: JSON.stringify(seifert.jwks),
        [REFERENCE_ENV.verdictJwk]: jwk,
        [REFERENCE_ENV.apiKeySecretArn]:
          "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:k-AbCdEf",
        [REFERENCE_ENV.modelBaseUrl]: "http://127.0.0.1:9",
        AWS_REGION: "ap-northeast-1",
        AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "secret",
      },
      { fetch, log: () => {} },
    );
    const request = await seifert.request();
    const accepted = await reviewer.accept(request.body);
    if (!accepted.ok) throw new Error(accepted.reason);
    expect(await accepted.run()).toMatchObject({
      decision: "approve",
      delivered: true,
    });
    expect(seen).toEqual([
      "POST secretsmanager.ap-northeast-1.amazonaws.com",
      "POST 127.0.0.1:9",
      "POST api.example.com",
    ]);
    expect(keys.keys).toHaveLength(1);
    expect(pair.publicKey.kty).toBe("OKP");
  });

  it("answers 202 over HTTP, reviews in the background and refuses what does not verify", async () => {
    const { seifert, reviewer, receiver, request } = await (async () => {
      const s = await setup([() => messageResponse(APPROVE_TEXT)]);
      return { ...s, request: await s.seifert.request() };
    })();
    const server = await serveReviewer(reviewer, { environment: {} });
    try {
      const ok = await fetch(server.origin, {
        method: "POST",
        body: request.body,
      });
      expect(ok.status).toBe(202);
      const bad = await fetch(server.origin, {
        method: "POST",
        body: (await seifert.request({}, { tamper: true })).body,
      });
      expect(bad.status).toBe(401);
      expect((await fetch(server.origin)).status).toBe(405);
      const results = await server.idle();
      expect(results).toMatchObject([{ decision: "approve", delivered: true }]);
      expect((await receiver.outcome(request.claims)).verdict.decision).toBe(
        "approve",
      );
    } finally {
      await server.close();
    }
    await expect(
      serveReviewer(reviewer, {
        environment: { AWS_LAMBDA_FUNCTION_NAME: "f" },
      }),
    ).rejects.toThrow(/Lambda/);
  });
});
