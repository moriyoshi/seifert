import type { ReviewBundle } from "@moriyoshi/seifert-core";
import {
  APPROVE,
  type BackendAnswer,
  runReviewerContract,
  sampleBundle,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { create, infra, lambdaReviewer, manifest } from "./index.js";

const FUNCTION =
  "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-reviewer:live";
const credentials = () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
});

/** A Lambda `Invoke` endpoint that answers as the test scripts it. */
function fakeLambda() {
  const queue: BackendAnswer[] = [];
  const received: {
    attemptKey: string;
    planId: string;
    reviewer: string;
    format: string;
  }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.url).toBe(
      `https://lambda.ap-northeast-1.amazonaws.com/2015-03-31/functions/${encodeURIComponent(FUNCTION)}/invocations`,
    );
    expect(request.headers.get("x-amz-invocation-type")).toBe(
      "RequestResponse",
    );
    expect(request.headers.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ap-northeast-1\/lambda\//,
    );
    const payload = (await request.json()) as {
      planId: string;
      reviewer: string;
      attemptKey: string;
      bundle: ReviewBundle;
    };
    received.push({
      attemptKey: payload.attemptKey,
      planId: payload.planId,
      reviewer: payload.reviewer,
      format: payload.bundle.format,
    });
    const answer = queue.shift() ?? { verdict: APPROVE };
    if ("hang" in answer)
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        ),
      );
    if ("unreachable" in answer) {
      // Unreachable for every retry of this call too.
      queue.unshift(answer);
      throw new TypeError("fetch failed");
    }
    if ("refuse" in answer)
      return new Response(JSON.stringify({ errorMessage: "boom" }), {
        status: 200,
        headers: { "x-amz-function-error": "Unhandled" },
      });
    return new Response(
      "body" in answer ? answer.body : JSON.stringify(answer.verdict),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof globalThis.fetch;
  return { fetch, queue, received };
}

runReviewerContract("reviewer-lambda", () => {
  const lambda = fakeLambda();
  return {
    reviewer: create(
      { functionArn: FUNCTION, requestTimeoutMs: 5000 },
      { fetch: lambda.fetch, credentials, sleep: async () => {} },
    ),
    next: (answer) => lambda.queue.push(answer),
    received: async () => lambda.received,
  };
});

describe("reviewer-lambda", () => {
  it("treats Lambda's refusals as refused and throttling as transport", async () => {
    const statuses = [403, 404, 429, 500];
    const reviewer = create(
      { functionArn: FUNCTION },
      {
        credentials,
        sleep: async () => {},
        fetch: (async () => {
          const status = statuses[0] as number;
          if (status < 429) statuses.shift();
          return new Response("{}", {
            status,
            headers: { "x-amzn-errortype": "SomeException" },
          });
        }) as typeof fetch,
      },
    );
    const reasons: (string | undefined)[] = [];
    for (let i = 0; i < 3; i++) {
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
      if (i === 2) statuses.shift();
    }
    expect(reasons).toEqual(["refused", "refused", "transport"]);
  });
  it("grants lambda:InvokeFunction through its module, on the configured function only", () => {
    expect(manifest.kind).toBe("reviewer");
    expect(
      infra.inputs({ functionArn: FUNCTION } as never, {} as never),
    ).toEqual({
      function_arn: FUNCTION,
    });
    expect(() =>
      lambdaReviewer({ functionArn: "arn:aws:lambda:x" } as never),
    ).toThrow();
    expect(lambdaReviewer({ functionArn: FUNCTION }).config).toMatchObject({
      timeoutSec: 60,
    });
  });
});
