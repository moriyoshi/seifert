import { bytesToBase64, env, type ReviewBundle } from "@moriyoshi/seifert-core";
import {
  APPROVE,
  type BackendAnswer,
  runReviewerContract,
  sampleBundle,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import {
  create,
  httpReviewer,
  infra,
  manifest,
  reviewerUrlIssue,
  signature,
  signedPayload,
} from "./index.js";

const KEY = new Uint8Array(32).fill(7);
const URL_ = "https://reviewer.example.com/review";

/** An endpoint that checks the signature and answers as the test scripts it. */
function fakeEndpoint() {
  const queue: BackendAnswer[] = [];
  const received: {
    attemptKey: string;
    planId: string;
    reviewer: string;
    format: string;
  }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toBe(URL_);
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    const body = String(init?.body);
    const timestamp = Number(headers.get("x-seifert-timestamp"));
    const key = headers.get("idempotency-key") as string;
    expect(headers.get("x-seifert-signature")).toBe(
      await signature(KEY, signedPayload(timestamp, key, body)),
    );
    const parsed = JSON.parse(body) as {
      planId: string;
      reviewer: string;
      attemptKey: string;
      bundle: ReviewBundle;
    };
    expect(parsed.attemptKey).toBe(key);
    received.push({
      attemptKey: parsed.attemptKey,
      planId: parsed.planId,
      reviewer: parsed.reviewer,
      format: parsed.bundle.format,
    });
    const answer = queue.shift() ?? { verdict: APPROVE };
    if ("hang" in answer)
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        ),
      );
    if ("unreachable" in answer) throw new TypeError("fetch failed");
    if ("refuse" in answer) return new Response("no", { status: 403 });
    return new Response(
      "body" in answer ? answer.body : JSON.stringify(answer.verdict),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof globalThis.fetch;
  return { fetch, queue, received };
}

runReviewerContract("reviewer-http", () => {
  const endpoint = fakeEndpoint();
  return {
    reviewer: create(
      { url: URL_, key: bytesToBase64(KEY) },
      { fetch: endpoint.fetch, now: () => 1_766_000_000_000 },
    ),
    next: (answer) => endpoint.queue.push(answer),
    received: async () => endpoint.received,
  };
});

describe("reviewer-http", () => {
  it("accepts https and loopback http only, and one key source", () => {
    expect(reviewerUrlIssue(URL_)).toBeUndefined();
    expect(reviewerUrlIssue("http://127.0.0.1:9/r")).toBeUndefined();
    expect(reviewerUrlIssue("http://reviewer.example.com/")).toMatch(/https/);
    expect(reviewerUrlIssue("https://u:p@reviewer.example.com/")).toMatch(
      /credentials/,
    );
    expect(() => httpReviewer({ url: URL_ })).toThrow(/exactly one HMAC key/);
    expect(() =>
      httpReviewer({
        url: URL_,
        keySecretArn:
          "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:r-AbCdEf",
        key: env("K"),
      }),
    ).toThrow(/exactly one/);
    expect(() =>
      create({ url: URL_, key: bytesToBase64(KEY.slice(0, 16)) }),
    ).toThrow(/32 bytes/);
  });
  it("refuses an answer that is not JSON, too large, or redirected", async () => {
    const answers: Response[] = [
      new Response(JSON.stringify(APPROVE), {
        headers: { "content-type": "text/plain" },
      }),
      new Response("x".repeat(70_000), {
        headers: { "content-type": "application/json" },
      }),
      new Response(null, { status: 302, headers: { location: "https://x" } }),
      new Response("oops", { status: 503 }),
    ];
    const reviewer = create(
      { url: URL_, key: bytesToBase64(KEY) },
      { fetch: (async () => answers.shift() as Response) as typeof fetch },
    );
    const reasons: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++)
      reasons.push(
        (
          await reviewer.review(sampleBundle(), {
            planId: "p",
            reviewer: "r",
            attemptKey: "k",
            signal: new AbortController().signal,
          })
        ).abstain?.reason,
      );
    expect(reasons).toEqual([
      "malformed",
      "malformed",
      "malformed",
      "transport",
    ]);
  });
  it("grants the steps role reading the key's secret only, and nothing on the standalone form", () => {
    expect(manifest.kind).toBe("reviewer");
    expect(infra.module.component).toBe("reviewer-http");
    const arn =
      "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:r-AbCdEf";
    expect(
      infra.inputs({ url: URL_, keySecretArn: arn } as never, {} as never),
    ).toEqual({ key_secret_arn: arn });
    expect(
      httpReviewer({ url: "http://127.0.0.1:9/", key: env("K") }).infra
        .capabilities,
    ).toEqual({ invoke: { primary: null } });
  });
});
