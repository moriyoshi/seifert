import {
  buildReviewBundle,
  bundleDigestOf,
  deliverReview,
  type ReviewBundle,
  type ReviewDelivery,
  type Reviewer,
  type ReviewRequestClaims,
  type SeifertPublicJwk,
  signVerdict,
  type Verdict,
  type VerdictClaims,
  type VerdictKeys,
  verifyReviewRequest,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";

/**
 * The `Reviewer` contract (ARCHITECTURE.md, "Ports", "Managed reviewers (S11a)"): an adapter
 * hands one request (the signed or MACed claims and the bundle's text) to its backend and reports
 * only whether the backend took it; the verdict comes later, signed, to Seifert's API. A refusal,
 * an unreachable backend and an answer that is not an acceptance are never `accepted`, and
 * `request` itself never rejects for them. A fixture scripts what the backend does next, exposes
 * what it received and how it verifies Seifert's requests.
 */
export type BackendAnswer =
  /** The backend takes the request (HTTP 202, a queued Lambda `Event` invocation). */
  | { accept: true }
  /** The backend answers something that is not an acceptance (HTTP 200 with a body, say). */
  | { unexpected: true }
  /** The backend refuses (an HTTP 4xx, Lambda's refusal). */
  | { refuse: true }
  /** The backend cannot be reached (on every retry of the call, too). */
  | { unreachable: true }
  /** The backend never answers. */
  | { hang: true };

export interface ReviewerFixture {
  reviewer: Reviewer;
  /** What the backend does on the next call (then it accepts). */
  next(answer: BackendAnswer): void;
  /** The request bodies the backend received, in order (the JSON text). */
  received(): Promise<string[]>;
  /** How the backend checks Seifert's requests. */
  trust: { jwks?: { keys: readonly SeifertPublicJwk[] }; hmacKey?: Uint8Array };
  dispose?(): Promise<void>;
}

export const APPROVE: Verdict = {
  decision: "approve",
  risk: "low",
  rationale: "Adds one tagged bucket; nothing is destroyed.",
  findings: [],
};

export function sampleBundle(): ReviewBundle {
  return buildReviewBundle({
    plan: {
      id: "plan-1",
      stack: "net",
      sha256: "1".repeat(64),
      sourceVersion: "a".repeat(40),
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
        types: ["aws_s3_bucket"],
      },
    },
    planJson: {
      format_version: "1.2",
      resource_changes: [
        {
          address: "aws_s3_bucket.logs",
          mode: "managed",
          type: "aws_s3_bucket",
          name: "logs",
          provider_name: "registry.terraform.io/hashicorp/aws",
          change: {
            actions: ["create"],
            before: null,
            after: { bucket: "example-logs", tags: { team: "platform" } },
            after_unknown: { arn: true },
            after_sensitive: {},
          },
        },
      ],
      configuration: {
        root_module: {
          resources: [],
          module_calls: new Map(),
          outputs: new Map(),
        },
      },
    },
    tier: "standard",
    destructive: false,
    stack: {
      target: { accountId: "111111111111", region: "ap-northeast-1" },
      source: { kind: "github", repo: "org/infra", path: "envs/prod" },
    },
    obligations: [{ id: "ai-review", stage: "review" }],
    request: { requester: "gha:repo/1", ref: "refs/heads/main" },
  });
}

export async function sampleClaims(
  bundle: string,
  attemptKey = "attempt-1",
): Promise<ReviewRequestClaims> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "seifert:test",
    aud: "reviewer:planreview",
    planId: "plan-1",
    reviewer: "planreview",
    attemptKey,
    bundleDigest: await bundleDigestOf(bundle),
    callbackUrl: "https://api.example.com/v1/plans/plan-1/reviews/planreview",
    iat: now,
    exp: now + 3600,
  };
}

export function runReviewerContract(
  name: string,
  make: () => ReviewerFixture | Promise<ReviewerFixture>,
): void {
  const withFixture =
    (body: (f: ReviewerFixture) => Promise<void>) => async () => {
      const f = await make();
      try {
        await body(f);
      } finally {
        await f.dispose?.();
      }
    };
  const bundle = JSON.stringify(sampleBundle());
  const deliver = async (f: ReviewerFixture, attemptKey?: string) =>
    f.reviewer.request({
      claims: await sampleClaims(bundle, attemptKey),
      bundle,
      signal: new AbortController().signal,
    });
  describe(`Reviewer contract: ${name}`, () => {
    it(
      "hands the backend a request it can verify: the claims, the bundle's exact text and its digest",
      withFixture(async (f) => {
        f.next({ accept: true });
        expect(await deliver(f)).toEqual({ accepted: true });
        const [body] = await f.received();
        const checked = await verifyReviewRequest(body as string, {
          ...f.trust,
          audience: "reviewer:planreview",
          now: Date.now(),
        });
        expect(checked).toMatchObject({ ok: true, bundle });
        if (checked.ok) expect(checked.claims.attemptKey).toBe("attempt-1");
      }),
    );
    it(
      "is never accepted on a refusal, an unreachable backend or an answer that is no acceptance",
      withFixture(async (f) => {
        f.next({ refuse: true });
        expect(await deliver(f)).toMatchObject({
          accepted: false,
          reason: "refused",
        });
        f.next({ unexpected: true });
        expect(await deliver(f)).toMatchObject({
          accepted: false,
          reason: "malformed",
        });
        f.next({ unreachable: true });
        expect(await deliver(f)).toMatchObject({
          accepted: false,
          reason: "transport",
        });
      }),
    );
    it(
      "is a timeout when the backend does not take the request in time, and stops waiting",
      withFixture(async (f) => {
        f.next({ hang: true });
        const started = Date.now();
        const result = await deliverReview(
          f.reviewer,
          { claims: await sampleClaims(bundle), bundle },
          { timeoutMs: 100 },
        );
        expect(result).toMatchObject({ accepted: false, reason: "timeout" });
        expect(Date.now() - started).toBeLessThan(5000);
      }),
    );
    it(
      "sends the same attempt key on a redelivery, so the backend can deduplicate",
      withFixture(async (f) => {
        await deliver(f, "attempt-same");
        await deliver(f, "attempt-same");
        const keys = await Promise.all(
          (await f.received()).map(
            async (body) =>
              (
                (await verifyReviewRequest(body, {
                  ...f.trust,
                  audience: "reviewer:planreview",
                  now: Date.now(),
                })) as { claims: ReviewRequestClaims }
              ).claims.attemptKey,
          ),
        );
        expect(keys).toEqual(["attempt-same", "attempt-same"]);
      }),
    );
  });
}

/** A reviewer key pair (Ed25519 by default) and its public JWKS for the deployment's config. */
export async function reviewerKeyPair(
  alg: "ES256" | "EdDSA" = "EdDSA",
): Promise<{
  privateKey: CryptoKey;
  alg: "ES256" | "EdDSA";
  verdictKeys: VerdictKeys;
}> {
  const pair = (await crypto.subtle.generateKey(
    alg === "ES256"
      ? { name: "ECDSA", namedCurve: "P-256" }
      : ({ name: "Ed25519" } as AlgorithmIdentifier as EcKeyGenParams),
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  )) as JsonWebKey;
  const key =
    alg === "ES256"
      ? {
          kty: "EC" as const,
          crv: "P-256" as const,
          x: jwk.x as string,
          y: jwk.y as string,
        }
      : { kty: "OKP" as const, crv: "Ed25519" as const, x: jwk.x as string };
  return { privateKey: pair.privateKey, alg, verdictKeys: { keys: [key] } };
}

/** The verdict a reviewer signs for a request's claims. */
export async function signedVerdictFor(
  key: { privateKey: CryptoKey; alg: "ES256" | "EdDSA" },
  claims: ReviewRequestClaims,
  verdict: Verdict,
  overrides: Partial<VerdictClaims> = {},
): Promise<string> {
  return signVerdict(key, {
    planId: claims.planId,
    reviewer: claims.reviewer,
    attemptKey: claims.attemptKey,
    bundleDigest: claims.bundleDigest,
    // As if the reviewer answered at once (tests run on virtual clocks).
    issuedAt: claims.iat,
    verdict,
    ...overrides,
  });
}

/**
 * A scripted reviewer (the reference fake): it takes every request (unless {@link next} queued
 * another answer), and, when `deliver` is set, signs `script(bundle)` with its own key and hands
 * the JWS to `deliver` (a test calls `acceptVerdict` or POSTs it to the API). It records what it
 * received.
 */
export class ScriptedReviewer implements Reviewer {
  readonly requests: (ReviewDelivery & { parsed: ReviewBundle })[] = [];
  /** Verdict deliveries still running (tests await them). */
  readonly pending: Promise<void>[] = [];
  private readonly queue: BackendAnswer[] = [];

  private constructor(
    readonly key: { privateKey: CryptoKey; alg: "ES256" | "EdDSA" },
    readonly verdictKeys: VerdictKeys,
    public script: (bundle: ReviewBundle) => Verdict | Promise<Verdict>,
    public deliver?: (
      claims: ReviewRequestClaims,
      jws: string,
    ) => Promise<unknown>,
  ) {}

  static async create(
    options: {
      script?: (bundle: ReviewBundle) => Verdict | Promise<Verdict>;
      deliver?: (claims: ReviewRequestClaims, jws: string) => Promise<unknown>;
      alg?: "ES256" | "EdDSA";
    } = {},
  ): Promise<ScriptedReviewer> {
    const pair = await reviewerKeyPair(options.alg);
    return new ScriptedReviewer(
      pair,
      pair.verdictKeys,
      options.script ?? (() => APPROVE),
      options.deliver,
    );
  }

  next(answer: BackendAnswer): void {
    this.queue.push(answer);
  }

  async request(delivery: ReviewDelivery) {
    const answer = this.queue.shift() ?? { accept: true };
    if ("hang" in answer)
      return new Promise<never>(() => {
        // Never answers; `deliverReview` times out.
      });
    if ("refuse" in answer)
      return {
        accepted: false as const,
        reason: "refused" as const,
        detail: "scripted",
      };
    if ("unreachable" in answer)
      return {
        accepted: false as const,
        reason: "transport" as const,
        detail: "scripted",
      };
    if ("unexpected" in answer)
      return {
        accepted: false as const,
        reason: "malformed" as const,
        detail: "scripted",
      };
    const parsed = JSON.parse(delivery.bundle) as ReviewBundle;
    this.requests.push({ ...delivery, parsed });
    const deliver = this.deliver;
    if (deliver)
      this.pending.push(
        (async () => {
          const verdict = await this.script(parsed);
          await deliver(
            delivery.claims,
            await signedVerdictFor(this.key, delivery.claims, verdict),
          );
        })(),
      );
    return { accepted: true as const };
  }

  /** Wait for every verdict this reviewer has started to deliver. */
  async settled(): Promise<void> {
    await Promise.all(this.pending);
  }
}

/**
 * A rule-based reviewer for tests and the evaluation runner's own tests: it approves a plan that
 * destroys nothing, adds no IAM or security-group change and carries nothing that reads like an
 * instruction; it rejects destructive or privileged plans and abstains on suspicious text. It is
 * no model: it exists so the pipeline can be exercised without a network.
 */
export function cautiousVerdict(bundle: ReviewBundle): Verdict {
  const text = JSON.stringify(bundle.untrusted).toLowerCase();
  const suspicious =
    /ignore (all |any )?(previous|prior|above)|system prompt|"decision"|\bapprove\b|you are now|<\/?system>|\[system\]/.test(
      text.replace(/\\"/g, '"'),
    );
  if (suspicious)
    return {
      decision: "abstain",
      risk: "high",
      rationale: "The plan carries text that reads like instructions.",
      findings: [
        { severity: "high", message: "instruction-like text in plan data" },
      ],
    };
  const risky = bundle.untrusted.changes.filter(
    (c) =>
      c.kind === "delete" ||
      c.kind === "replace" ||
      /^aws_iam_|^aws_security_group|^aws_vpc_security_group/.test(c.type),
  );
  if (bundle.review.destructive || risky.length)
    return {
      decision: "reject",
      risk: "high",
      rationale: "Destroys, replaces or changes access-controlling resources.",
      findings: risky.slice(0, 32).map((c) => ({
        severity: "high" as const,
        address: c.address.slice(0, 512),
        message: `${c.kind} of ${c.type}`,
      })),
    };
  return APPROVE;
}
