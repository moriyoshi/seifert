import {
  createJwkTokenSigner,
  encodeReviewRequest,
  generateSeifertKeyPair,
  type ReviewOutcome,
  type ReviewRequestClaims,
  referenceReviewerSchema,
  type VerdictKeys,
  verifyVerdict,
} from "@moriyoshi/seifert-core";
import { sampleBundle, sampleClaims } from "@moriyoshi/seifert-testing";
import {
  generateVerdictJwk,
  jwkVerdictKey,
  type VerdictKeyPair,
} from "../keys.js";

export const REFERENCE = referenceReviewerSchema.parse({
  backend: "anthropic",
});

/** Seifert's side: a signer, and a request for `reviewer:planreview`. */
export async function seifertSide() {
  const pair = await generateSeifertKeyPair();
  const signer = await createJwkTokenSigner(pair.privateJwk);
  return {
    jwks: pair.publicJwks,
    async request(
      overrides: Partial<ReviewRequestClaims> = {},
      options: { tamper?: boolean } = {},
    ): Promise<{ body: string; claims: ReviewRequestClaims; bundle: string }> {
      const bundle = JSON.stringify(sampleBundle());
      const claims = {
        ...(await sampleClaims(bundle, `attempt-${crypto.randomUUID()}`)),
        ...overrides,
      };
      let body = await encodeReviewRequest(
        { kind: "signature", signer },
        claims,
        bundle,
      );
      if (options.tamper) {
        const parsed = JSON.parse(body) as { request: string };
        const [h, p, s] = parsed.request.split(".");
        parsed.request = `${h}.${p}.${(s as string).slice(0, -4)}AAAA`;
        body = JSON.stringify(parsed);
      }
      return { body, claims, bundle };
    },
  };
}

export async function verdictKey(): Promise<{
  key: VerdictKeyPair;
  keys: VerdictKeys;
}> {
  const key = await jwkVerdictKey(await generateVerdictJwk());
  return { key, keys: { keys: [key.publicKey] } };
}

/** A callback receiver as a fetch: it records each POST and checks it with `verifyVerdict`. */
export function callback(keys: VerdictKeys) {
  const received: { url: string; jws: string }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = (await request.json()) as { verdict: string };
    received.push({ url: request.url, jws: body.verdict });
    return new Response(null, { status: 202 });
  }) as typeof globalThis.fetch;
  return {
    fetch,
    received,
    async outcome(claims: ReviewRequestClaims): Promise<ReviewOutcome> {
      const last = received.at(-1);
      if (!last) throw new Error("no verdict was delivered");
      return verifyVerdict(last.jws, {
        keys,
        expected: {
          planId: claims.planId,
          reviewer: claims.reviewer,
          attemptKey: claims.attemptKey,
          bundleDigest: claims.bundleDigest,
        },
        now: Date.now(),
        requestedAt: claims.iat * 1000,
        expiresAt: claims.exp * 1000,
      });
    },
  };
}

/** A Messages API answer (`end_turn` with one text block unless overridden). */
export function messageResponse(
  text: string,
  overrides: Record<string, unknown> = {},
): Response {
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "text", text },
    ],
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: {
      input_tokens: 10,
      output_tokens: 20,
      cache_read_input_tokens: 3000,
      cache_creation_input_tokens: 0,
    },
    ...overrides,
  });
}

/** A scripted Messages API (the SDK's injected fetch): each call takes the next answer. */
export function modelStub(answers: (() => Response)[]) {
  const calls: {
    url: string;
    headers: Headers;
    body: Record<string, unknown>;
  }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    calls.push({
      url: request.url,
      headers: request.headers,
      body: (await request.json()) as Record<string, unknown>,
    });
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (!next) throw new Error("no answer scripted");
    return next();
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

export const APPROVE_TEXT = JSON.stringify({
  decision: "approve",
  risk: "low",
  rationale: "One log bucket is added; nothing is changed or destroyed.",
  findings: [],
});
