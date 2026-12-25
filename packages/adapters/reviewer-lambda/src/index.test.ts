import {
  createJwkTokenSigner,
  generateSeifertKeyPair,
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
  infra,
  lambdaReviewer,
  MAX_EVENT_BYTES,
  manifest,
} from "./index.js";

const FUNCTION =
  "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-reviewer:live";
const credentials = () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
});
const verdictKeys = (await reviewerKeyPair("ES256")).verdictKeys;

/** A Lambda `Invoke` endpoint that answers as the test scripts it. */
function fakeLambda() {
  const queue: BackendAnswer[] = [];
  const received: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.url).toBe(
      `https://lambda.ap-northeast-1.amazonaws.com/2015-03-31/functions/${encodeURIComponent(FUNCTION)}/invocations`,
    );
    expect(request.headers.get("x-amz-invocation-type")).toBe("Event");
    expect(request.headers.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ap-northeast-1\/lambda\//,
    );
    const answer = queue.shift() ?? { accept: true };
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
    received.push(await request.text());
    if ("refuse" in answer)
      return new Response("{}", {
        status: 403,
        headers: { "x-amzn-errortype": "AccessDeniedException" },
      });
    if ("unexpected" in answer) return new Response("{}", { status: 200 });
    return new Response(null, { status: 202 });
  }) as typeof globalThis.fetch;
  return { fetch, queue, received };
}

runReviewerContract("reviewer-lambda (auth: signature)", async () => {
  const lambda = fakeLambda();
  const pair = await generateSeifertKeyPair();
  return {
    reviewer: create(
      { functionArn: FUNCTION },
      {
        auth: {
          kind: "signature",
          signer: await createJwkTokenSigner(pair.privateJwk),
        },
        fetch: lambda.fetch,
        credentials,
        sleep: async () => {},
      },
    ),
    next: (answer) => lambda.queue.push(answer),
    received: async () => lambda.received,
    trust: { jwks: pair.publicJwks },
  };
});

runReviewerContract("reviewer-lambda (auth: hmac)", () => {
  const lambda = fakeLambda();
  const key = new Uint8Array(32).fill(1);
  return {
    reviewer: create(
      { functionArn: FUNCTION },
      {
        auth: { kind: "hmac", key },
        fetch: lambda.fetch,
        credentials,
        sleep: async () => {},
      },
    ),
    next: (answer) => lambda.queue.push(answer),
    received: async () => lambda.received,
    trust: { hmacKey: key },
  };
});

describe("reviewer-lambda", () => {
  it("refuses an event over Lambda's asynchronous limit before sending it", async () => {
    let sent = 0;
    const reviewer = create(
      { functionArn: FUNCTION },
      {
        auth: { kind: "hmac", key: new Uint8Array(32) },
        credentials,
        fetch: (async () => {
          sent += 1;
          return new Response(null, { status: 202 });
        }) as typeof fetch,
      },
    );
    const bundle = JSON.stringify({
      ...sampleBundle(),
      pad: "x".repeat(MAX_EVENT_BYTES),
    });
    expect(
      await reviewer.request({
        claims: await sampleClaims(bundle),
        bundle,
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ accepted: false, reason: "refused" });
    expect(sent).toBe(0);
  });
  it("grants lambda:InvokeFunction through its module, and the key's secret with auth: hmac", () => {
    expect(manifest.kind).toBe("reviewer");
    const secret =
      "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:k-AbCdEf";
    expect(
      infra.inputs(
        { functionArn: FUNCTION, auth: "signature", verdictKeys } as never,
        {} as never,
      ),
    ).toEqual({ function_arn: FUNCTION });
    expect(
      infra.inputs(
        {
          functionArn: FUNCTION,
          auth: "hmac",
          keySecretArn: secret,
          verdictKeys,
        } as never,
        {} as never,
      ),
    ).toEqual({ function_arn: FUNCTION, key_secret_arn: secret });
    expect(() =>
      lambdaReviewer({ functionArn: FUNCTION, auth: "hmac", verdictKeys }),
    ).toThrow(/keySecretArn/);
    expect(
      lambdaReviewer({ functionArn: FUNCTION, auth: "signature", verdictKeys })
        .config,
    ).toMatchObject({
      timeoutSec: 3600,
    });
  });
});
