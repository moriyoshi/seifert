import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awsRequest } from "@moriyoshi/seifert-aws-signing";
import {
  bundleDigestOf,
  createJwkTokenSigner,
  deliverReview,
  generateSeifertKeyPair,
  newAttemptKey,
  type ReviewRequestClaims,
  verifyReviewRequest,
  verifyVerdict,
} from "@moriyoshi/seifert-core";
import { managedReviewer } from "@moriyoshi/seifert-platform-aws";
import {
  generateVerdictJwk,
  jwkVerdictKey,
} from "@moriyoshi/seifert-reference-reviewer";
import { create as lambdaReviewer } from "@moriyoshi/seifert-reviewer-lambda";
import { reviewerKeyPair, sampleBundle } from "@moriyoshi/seifert-testing";
import { build } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import { zip } from "./zip.js";

/**
 * Opt-in (S11a): managed reviews against winterbaume, an AWS emulator that really executes Lambda
 * functions in microVMs. `SEIFERT_TEST_WINTERBAUME` names its endpoint; the server must run with
 * `--lambda-execute --lambda-network` (the function delivers its verdict to this process over
 * the host's loopback). Skipped otherwise: `pnpm test` needs no emulator.
 *
 * - `reviewer-lambda`: Seifert's signed `Event` invocation of a real function, which verifies the
 *   request against Seifert's public keys and the bundle's digest, signs a verdict with its own
 *   Ed25519 key and POSTs it to the callback; the verdict is checked as the API checks it.
 * - `reviewer-http` with `auth: hmac`: the key read from Secrets Manager (`GetSecretValue`).
 * - The reference reviewer (S11b): its Lambda bundle (as `seifert build` makes it) deployed as a
 *   real function, its Anthropic API key read from Secrets Manager, its model endpoint a loopback
 *   stub answering a canned Messages response, invoked through `reviewer-lambda`; its signed
 *   verdict reaches the callback. winterbaume's KMS `Sign` returns no ECDSA signature, so the
 *   verdict key is a JWK here (`SEIFERT_REVIEWER_VERDICT_JWK`), not KMS.
 */
const ENDPOINT = process.env.SEIFERT_TEST_WINTERBAUME;
const REGION = "ap-northeast-1";
const credentials = () => ({
  accessKeyId: "AKIDWINTERBAUME0000",
  secretAccessKey: "winterbaume-secret-key-for-tests",
});
const scratch: string[] = [];
afterAll(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
});

async function aws(
  service: string,
  path: string,
  body: unknown,
  target?: string,
) {
  const response = await awsRequest({
    service,
    region: REGION,
    url: `${ENDPOINT}${path}`,
    method: "POST",
    body: JSON.stringify(body),
    protocol: target ? "json" : "s3",
    allowHttpErrors: true,
    headers: {
      "content-type": target
        ? "application/x-amz-json-1.1"
        : "application/json",
      ...(target ? { "x-amz-target": target } : {}),
    },
    credentials,
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(`${service} ${path}: ${response.status} ${text}`);
  return JSON.parse(text || "{}") as Record<string, unknown>;
}

/** The reviewer function: the protocol's own checks, bundled with esbuild into one module. */
async function reviewerZip(): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "seifert-wb-"));
  scratch.push(dir);
  const core = join(import.meta.dirname, "../../core/src/index.ts");
  const entry = join(dir, "handler.ts");
  await writeFile(
    entry,
    `import { signVerdict, verifyReviewRequest } from ${JSON.stringify(core)};
export const handler = async (event: { request: string; bundle: string }) => {
  const checked = await verifyReviewRequest(JSON.stringify(event), {
    jwks: JSON.parse(process.env.SEIFERT_JWKS as string),
    audience: "reviewer:planreview",
    now: Date.now(),
  });
  if (!checked.ok) throw new Error("refused: " + checked.reason);
  const key = await crypto.subtle.importKey(
    "jwk",
    JSON.parse(process.env.REVIEWER_JWK as string),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const bundle = JSON.parse(checked.bundle);
  const destructive = bundle.review.destructive === true;
  const jws = await signVerdict({ privateKey: key, alg: "EdDSA" }, {
    planId: checked.claims.planId,
    reviewer: checked.claims.reviewer,
    attemptKey: checked.claims.attemptKey,
    bundleDigest: checked.claims.bundleDigest,
    issuedAt: Math.floor(Date.now() / 1000),
    verdict: {
      decision: destructive ? "reject" : "approve",
      risk: destructive ? "high" : "low",
      rationale: "reviewed in a winterbaume microVM",
      findings: [],
    },
  });
  const answer = await fetch(checked.claims.callbackUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ verdict: jws }),
  });
  return { delivered: answer.status };
};
`,
  );
  const out = join(dir, "index.mjs");
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    conditions: ["development"],
    outfile: out,
    logLevel: "error",
  });
  return zip([
    { name: "index.mjs", data: new Uint8Array(await readFile(out)) },
  ]);
}

/** A verdict receiver on loopback, as the API's route. */
async function receiver() {
  const verdicts: { path: string; verdict: unknown }[] = [];
  let notify: (() => void) | undefined;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      verdicts.push({
        path: request.url ?? "",
        verdict: (JSON.parse(body) as { verdict: unknown }).verdict,
      });
      response.writeHead(202).end();
      notify?.();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    verdicts,
    next: (timeoutMs: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("no verdict")),
          timeoutMs,
        );
        notify = () => {
          clearTimeout(timer);
          resolve();
        };
      }),
    close: () => server.close(),
  };
}

async function claimsFor(
  bundle: string,
  callbackUrl: string,
): Promise<ReviewRequestClaims> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "seifert:winterbaume",
    aud: "reviewer:planreview",
    planId: "plan-wb-1",
    reviewer: "planreview",
    attemptKey: newAttemptKey(),
    bundleDigest: await bundleDigestOf(bundle),
    callbackUrl,
    iat: now,
    exp: now + 3600,
  };
}

describe.skipIf(!ENDPOINT)(
  "managed reviewers on winterbaume (SEIFERT_TEST_WINTERBAUME)",
  () => {
    it("invokes a real function asynchronously with a signed request and takes its signed verdict", async () => {
      const seifert = await generateSeifertKeyPair();
      const reviewerKey = await reviewerKeyPair("EdDSA");
      const privateJwk = await crypto.subtle.exportKey(
        "jwk",
        reviewerKey.privateKey,
      );
      const name = `seifert-reviewer-${Date.now()}`;
      const created = await aws("lambda", "/2015-03-31/functions", {
        FunctionName: name,
        Runtime: "nodejs22.x",
        Architectures: ["arm64"],
        Handler: "index.handler",
        Role: "arn:aws:iam::123456789012:role/reviewer",
        Timeout: 60,
        Code: { ZipFile: Buffer.from(await reviewerZip()).toString("base64") },
        Environment: {
          Variables: {
            SEIFERT_JWKS: JSON.stringify(seifert.publicJwks),
            REVIEWER_JWK: JSON.stringify(privateJwk),
          },
        },
      });
      const functionArn = String(created.FunctionArn);
      const callback = await receiver();
      try {
        const reviewer = lambdaReviewer(
          { functionArn, endpoint: ENDPOINT as string },
          {
            auth: {
              kind: "signature",
              signer: await createJwkTokenSigner(seifert.privateJwk),
            },
            credentials,
          },
        );
        const bundle = JSON.stringify(sampleBundle());
        const claims = await claimsFor(
          bundle,
          `${callback.origin}/v1/plans/plan-wb-1/reviews/planreview`,
        );
        const arrived = callback.next(120_000);
        expect(await deliverReview(reviewer, { claims, bundle })).toEqual({
          accepted: true,
        });
        await arrived;
        const [delivery] = callback.verdicts;
        expect(delivery?.path).toBe("/v1/plans/plan-wb-1/reviews/planreview");
        const outcome = await verifyVerdict(delivery?.verdict, {
          keys: reviewerKey.verdictKeys,
          expected: claims,
          now: Date.now(),
          requestedAt: claims.iat * 1000,
          expiresAt: claims.exp * 1000,
        });
        expect(outcome.verdict).toMatchObject({
          decision: "approve",
          rationale: "reviewed in a winterbaume microVM",
        });
        // Another key's verdict would never count.
        const stranger = await reviewerKeyPair("EdDSA");
        expect(
          (
            await verifyVerdict(delivery?.verdict, {
              keys: stranger.verdictKeys,
              expected: claims,
              now: Date.now(),
              requestedAt: claims.iat * 1000,
              expiresAt: claims.exp * 1000,
            })
          ).abstain?.reason,
        ).toBe("signature");
      } finally {
        callback.close();
      }
    }, 180_000);

    it("runs the reference reviewer as a real function: API key from Secrets Manager, a stubbed model, a signed verdict at the callback", async () => {
      const seifert = await generateSeifertKeyPair();
      const verdictJwk = await generateVerdictJwk();
      const verdictKey = await jwkVerdictKey(verdictJwk);
      // The reviewer's Lambda bundle, as `seifert build` makes it.
      const dir = await mkdtemp(join(tmpdir(), "seifert-wb-ref-"));
      scratch.push(dir);
      const out = join(dir, "index.mjs");
      await build({
        stdin: {
          contents: `export { handler } from "@moriyoshi/seifert-reference-reviewer/lambda";`,
          resolveDir: import.meta.dirname,
          loader: "ts",
        },
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        conditions: ["development"],
        outfile: out,
        logLevel: "error",
      });
      const apiKey = `sk-test-${crypto.randomUUID()}`;
      const secret = await aws(
        "secretsmanager",
        "/",
        { Name: `seifert-anthropic-${Date.now()}`, SecretString: apiKey },
        "secretsmanager.CreateSecret",
      );
      // The model: a loopback stub answering one canned Messages response.
      const asked: { auth: string; body: Record<string, unknown> }[] = [];
      const model = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
        });
        request.on("end", () => {
          asked.push({
            auth: String(
              request.headers.authorization ?? request.headers["x-api-key"],
            ),
            body: JSON.parse(body) as Record<string, unknown>,
          });
          response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              id: "msg_wb",
              type: "message",
              role: "assistant",
              model: "claude-opus-5-5",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    decision: "approve",
                    risk: "low",
                    rationale: "A log bucket is added (stubbed model).",
                    findings: [],
                  }),
                },
              ],
              stop_reason: "end_turn",
              stop_sequence: null,
              stop_details: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            }),
          );
        });
      });
      await new Promise<void>((resolve) =>
        model.listen(0, "127.0.0.1", resolve),
      );
      const modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
      const created = await aws("lambda", "/2015-03-31/functions", {
        FunctionName: `seifert-reference-${Date.now()}`,
        Runtime: "nodejs22.x",
        Architectures: ["arm64"],
        Handler: "index.handler",
        Role: "arn:aws:iam::123456789012:role/reviewer",
        Timeout: 120,
        Code: {
          ZipFile: Buffer.from(
            zip([
              { name: "index.mjs", data: new Uint8Array(await readFile(out)) },
            ]),
          ).toString("base64"),
        },
        Environment: {
          Variables: {
            SEIFERT_REVIEWER_NAME: "planreview",
            SEIFERT_REVIEWER_REFERENCE: JSON.stringify({
              backend: "anthropic",
            }),
            SEIFERT_REVIEWER_REQUEST_JWKS: JSON.stringify(seifert.publicJwks),
            SEIFERT_REVIEWER_VERDICT_JWK: verdictJwk,
            SEIFERT_REVIEWER_API_KEY_SECRET_ARN: String(secret.ARN),
            SEIFERT_REVIEWER_MODEL_BASE_URL: modelUrl,
            SEIFERT_REVIEWER_AWS_ENDPOINT: ENDPOINT as string,
            AWS_REGION: REGION,
          },
        },
      });
      const callback = await receiver();
      try {
        const reviewer = lambdaReviewer(
          {
            functionArn: String(created.FunctionArn),
            endpoint: ENDPOINT as string,
          },
          {
            auth: {
              kind: "signature",
              signer: await createJwkTokenSigner(seifert.privateJwk),
            },
            credentials,
          },
        );
        const bundle = JSON.stringify(sampleBundle());
        const claims = await claimsFor(
          bundle,
          `${callback.origin}/v1/plans/plan-wb-1/reviews/planreview`,
        );
        const arrived = callback.next(150_000);
        expect(await deliverReview(reviewer, { claims, bundle })).toEqual({
          accepted: true,
        });
        await arrived;
        const outcome = await verifyVerdict(callback.verdicts[0]?.verdict, {
          keys: { keys: [verdictKey.publicKey] },
          expected: claims,
          now: Date.now(),
          requestedAt: claims.iat * 1000,
          expiresAt: claims.exp * 1000,
        });
        expect(outcome.abstain).toBeUndefined();
        expect(outcome.verdict).toMatchObject({
          decision: "approve",
          rationale: "A log bucket is added (stubbed model).",
        });
        // The model was asked once, with the key from Secrets Manager and the bundle as sent.
        expect(asked).toHaveLength(1);
        expect(asked[0]?.auth).toMatch(new RegExp(`${apiKey}$`));
        expect(asked[0]?.body.messages).toEqual([
          { role: "user", content: [{ type: "text", text: bundle }] },
        ]);
        expect(asked[0]?.body.output_config).toMatchObject({ effort: "high" });
      } finally {
        callback.close();
        model.close();
      }
    }, 240_000);

    it("reads reviewer-http's HMAC key from Secrets Manager and MACs its request with it", async () => {
      const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
      const secret = await aws(
        "secretsmanager",
        "/",
        {
          Name: `seifert-reviewer-key-${Date.now()}`,
          SecretString: key.toString("base64"),
        },
        "secretsmanager.CreateSecret",
      );
      const bodies: string[] = [];
      const endpoint = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
        });
        request.on("end", () => {
          bodies.push(body);
          response.writeHead(202).end();
        });
      });
      await new Promise<void>((resolve) =>
        endpoint.listen(0, "127.0.0.1", resolve),
      );
      try {
        const url = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/review`;
        const managed = managedReviewer(
          "reviewer-http",
          {
            url,
            auth: "hmac",
            keySecretArn: String(secret.ARN),
            timeoutSec: 60,
          },
          {
            credentials,
            environment: {},
            secretsEndpoint: ENDPOINT as string,
          },
        );
        const bundle = JSON.stringify(sampleBundle());
        const claims = await claimsFor(bundle, "http://127.0.0.1:1/unused");
        expect(
          await deliverReview(managed.reviewer, { claims, bundle }),
        ).toEqual({
          accepted: true,
        });
        const checked = await verifyReviewRequest(bodies[0] as string, {
          hmacKey: key,
          audience: "reviewer:planreview",
          now: Date.now(),
        });
        expect(checked).toMatchObject({
          ok: true,
          claims: { attemptKey: claims.attemptKey },
        });
        expect(
          (
            await verifyReviewRequest(bodies[0] as string, {
              hmacKey: Buffer.alloc(32),
              audience: "reviewer:planreview",
              now: Date.now(),
            })
          ).ok,
        ).toBe(false);
      } finally {
        endpoint.close();
      }
    }, 60_000);
  },
);
