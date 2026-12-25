import {
  createJwkTokenSigner,
  env,
  generateSeifertKeyPair,
  type RequestAuth,
} from "@moriyoshi/seifert-core";
import {
  type BackendAnswer,
  reviewerKeyPair,
  runReviewerContract,
  sampleBundle,
  sampleClaims,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import {
  create,
  httpReviewer,
  infra,
  manifest,
  reviewerUrlIssue,
} from "./index.js";

const URL_ = "https://reviewer.example.com/review";
const HMAC_KEY = new Uint8Array(32).fill(7);
const verdictKeys = (await reviewerKeyPair()).verdictKeys;

/** An endpoint that answers as the test scripts it and keeps every body. */
function fakeEndpoint() {
  const queue: BackendAnswer[] = [];
  const received: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toBe(URL_);
    expect(init?.redirect).toBe("error");
    const body = String(init?.body);
    const headers = new Headers(init?.headers);
    expect(headers.get("idempotency-key")).toBeTruthy();
    const answer = queue.shift() ?? { accept: true };
    if ("hang" in answer)
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        ),
      );
    if ("unreachable" in answer) throw new TypeError("fetch failed");
    received.push(body);
    if ("refuse" in answer) return new Response("no", { status: 403 });
    if ("unexpected" in answer)
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    return new Response(null, { status: 202 });
  }) as typeof globalThis.fetch;
  return { fetch, queue, received };
}

async function signatureAuth(): Promise<{
  auth: RequestAuth;
  jwks: { keys: never[] };
}> {
  const pair = await generateSeifertKeyPair();
  return {
    auth: {
      kind: "signature",
      signer: await createJwkTokenSigner(pair.privateJwk),
    },
    jwks: pair.publicJwks as never,
  };
}

runReviewerContract("reviewer-http (auth: signature)", async () => {
  const endpoint = fakeEndpoint();
  const { auth, jwks } = await signatureAuth();
  return {
    reviewer: create({ url: URL_ }, { auth, fetch: endpoint.fetch }),
    next: (answer) => endpoint.queue.push(answer),
    received: async () => endpoint.received,
    trust: { jwks },
  };
});

runReviewerContract("reviewer-http (auth: hmac)", () => {
  const endpoint = fakeEndpoint();
  return {
    reviewer: create(
      { url: URL_ },
      { auth: { kind: "hmac", key: HMAC_KEY }, fetch: endpoint.fetch },
    ),
    next: (answer) => endpoint.queue.push(answer),
    received: async () => endpoint.received,
    trust: { hmacKey: HMAC_KEY },
  };
});

describe("reviewer-http", () => {
  const base = { url: URL_, verdictKeys };
  it("accepts https and loopback http only, needs auth, and one key source exactly for hmac", () => {
    expect(reviewerUrlIssue(URL_)).toBeUndefined();
    expect(reviewerUrlIssue("http://127.0.0.1:9/r")).toBeUndefined();
    expect(reviewerUrlIssue("http://reviewer.example.com/")).toMatch(/https/);
    expect(reviewerUrlIssue("https://u:p@reviewer.example.com/")).toMatch(
      /credentials/,
    );
    expect(() => httpReviewer({ ...base } as never)).toThrow(/auth/);
    expect(() => httpReviewer({ ...base, auth: "hmac" })).toThrow(
      /exactly one key source/,
    );
    expect(() =>
      httpReviewer({
        ...base,
        auth: "hmac",
        keySecretArn:
          "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:r-AbCdEf",
        key: env("K"),
      }),
    ).toThrow(/exactly one/);
    expect(() =>
      httpReviewer({ ...base, auth: "signature", key: env("K") }),
    ).toThrow(/signer: no HMAC key/);
    expect(() =>
      httpReviewer({ url: URL_, auth: "signature" } as never),
    ).toThrow(/verdictKeys/);
    expect(httpReviewer({ ...base, auth: "signature" }).config).toMatchObject({
      timeoutSec: 3600,
    });
    expect(() =>
      httpReviewer({ ...base, auth: "signature", timeoutSec: 3601 }),
    ).toThrow();
    expect(() =>
      create(
        { url: URL_ },
        { auth: { kind: "hmac", key: HMAC_KEY.slice(0, 16) } },
      ),
    ).toThrow(/32 bytes/);
  });
  it("is refused when a redirect is answered", async () => {
    const reviewer = create(
      { url: URL_ },
      {
        auth: { kind: "hmac", key: HMAC_KEY },
        fetch: (async () =>
          new Response(null, { status: 302 })) as typeof fetch,
      },
    );
    const bundle = JSON.stringify(sampleBundle());
    expect(
      await reviewer.request({
        claims: await sampleClaims(bundle),
        bundle,
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ accepted: false, reason: "malformed" });
  });
  it("grants the steps role the key's secret with auth: hmac on aws, and nothing otherwise", () => {
    expect(manifest.kind).toBe("reviewer");
    expect(infra.module.component).toBe("reviewer-http");
    const arn =
      "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:r-AbCdEf";
    const hmac = httpReviewer({ ...base, auth: "hmac", keySecretArn: arn });
    expect(hmac.infra.inputs(hmac.config as never, {} as never)).toEqual({
      key_secret_arn: arn,
    });
    const signed = httpReviewer({ ...base, auth: "signature" });
    expect(signed.infra.capabilities).toEqual({ invoke: { primary: null } });
    expect(signed.manifest.accessFreeCapabilities).toEqual(["invoke"]);
  });
});
