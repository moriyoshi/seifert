import { describe, expect, it } from "vitest";
import { acceptVerdict } from "./managed-review.js";
import {
  bundleDigestOf,
  claimedAttempt,
  encodeReviewRequest,
  newAttemptKey,
  signVerdict,
  type VerdictClaims,
  verifyReviewRequest,
  verifyVerdict,
} from "./review-protocol.js";
import type { ReviewRequestClaims, Verdict, VerdictKeys } from "./reviewer.js";
import { createJwkTokenSigner, generateSeifertKeyPair } from "./seifert-jwt.js";

const VERDICT: Verdict = {
  decision: "approve",
  risk: "low",
  rationale: "fine",
  findings: [],
};
const NOW = 1_800_000_000_000;

async function keyPair(alg: "ES256" | "EdDSA") {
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
          kid: "k1",
        }
      : {
          kty: "OKP" as const,
          crv: "Ed25519" as const,
          x: jwk.x as string,
          kid: "k1",
        };
  return { privateKey: pair.privateKey, keys: { keys: [key] } as VerdictKeys };
}

async function claims(bundle: string): Promise<ReviewRequestClaims> {
  return {
    iss: "seifert:test",
    aud: "reviewer:planreview",
    planId: "p1",
    reviewer: "planreview",
    attemptKey: newAttemptKey(),
    bundleDigest: await bundleDigestOf(bundle),
    callbackUrl: "https://api.example.com/v1/plans/p1/reviews/planreview",
    iat: NOW / 1000,
    exp: NOW / 1000 + 3600,
  };
}

describe("the review request", () => {
  it("is signed with the deployment's signer, or MACed, and checked by the reviewer", async () => {
    const pair = await generateSeifertKeyPair();
    const signer = await createJwkTokenSigner(pair.privateJwk);
    const bundle = JSON.stringify({ format: "seifert-review-bundle/v1" });
    const c = await claims(bundle);
    const signed = await encodeReviewRequest(
      { kind: "signature", signer },
      c,
      bundle,
    );
    const trust = {
      jwks: pair.publicJwks,
      audience: "reviewer:planreview",
      now: NOW,
    };
    expect(await verifyReviewRequest(signed, trust)).toMatchObject({
      ok: true,
      claims: c,
      bundle,
    });
    // Another audience, a changed bundle, an expired request or another key: refused.
    expect(
      (
        await verifyReviewRequest(signed, {
          ...trust,
          audience: "reviewer:other",
        })
      ).ok,
    ).toBe(false);
    const tampered = JSON.stringify({
      ...JSON.parse(signed),
      bundle: `${bundle} `,
    });
    expect(await verifyReviewRequest(tampered, trust)).toMatchObject({
      ok: false,
      reason: "bundle digest mismatch",
    });
    expect(
      (await verifyReviewRequest(signed, { ...trust, now: NOW + 7_200_000 }))
        .ok,
    ).toBe(false);
    const other = await generateSeifertKeyPair();
    expect(
      (await verifyReviewRequest(signed, { ...trust, jwks: other.publicJwks }))
        .ok,
    ).toBe(false);
    const key = new Uint8Array(32).fill(3);
    const maced = await encodeReviewRequest({ kind: "hmac", key }, c, bundle);
    expect(
      (
        await verifyReviewRequest(maced, {
          hmacKey: key,
          audience: c.aud,
          now: NOW,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await verifyReviewRequest(maced, {
          hmacKey: new Uint8Array(32),
          audience: c.aud,
          now: NOW,
        })
      ).ok,
    ).toBe(false);
  });
});

describe("the signed verdict", () => {
  for (const alg of ["ES256", "EdDSA"] as const)
    it(`accepts a verdict signed with the reviewer's ${alg} key for exactly this attempt`, async () => {
      const { privateKey, keys } = await keyPair(alg);
      const c = await claims("{}");
      const verdictClaims: VerdictClaims = {
        planId: c.planId,
        reviewer: c.reviewer,
        attemptKey: c.attemptKey,
        bundleDigest: c.bundleDigest,
        issuedAt: NOW / 1000 + 10,
        verdict: VERDICT,
      };
      const jws = await signVerdict(
        { privateKey, alg, kid: "k1" },
        verdictClaims,
      );
      expect(claimedAttempt(jws)).toBe(c.attemptKey);
      const options = {
        keys,
        expected: {
          planId: c.planId,
          reviewer: c.reviewer,
          attemptKey: c.attemptKey,
          bundleDigest: c.bundleDigest,
        },
        now: NOW + 20_000,
        requestedAt: NOW,
        expiresAt: NOW + 3_600_000,
      };
      expect(await verifyVerdict(jws, options)).toEqual({ verdict: VERDICT });
      const reason = async (
        value: unknown,
        over: Partial<typeof options> = {},
      ) =>
        (await verifyVerdict(value, { ...options, ...over })).abstain?.reason;
      expect(await reason("not a jws")).toBe("unsigned");
      expect(await reason(undefined)).toBe("unsigned");
      const other = await keyPair(alg);
      expect(await reason(jws, { keys: other.keys })).toBe("signature");
      const parts = jws.split(".");
      expect(
        await reason(`${parts[0]}.${parts[1]}.${parts[2]?.slice(0, -4)}AAAA`),
      ).toBe("signature");
      for (const field of [
        "planId",
        "reviewer",
        "attemptKey",
        "bundleDigest",
      ] as const) {
        const wrong = await signVerdict(
          { privateKey, alg },
          { ...verdictClaims, [field]: "x" },
        );
        expect(await reason(wrong)).toBe("mismatch");
      }
      expect(await reason(jws, { now: NOW + 3_600_001 })).toBe("expired");
      const early = await signVerdict(
        { privateKey, alg },
        { ...verdictClaims, issuedAt: NOW / 1000 - 3600 },
      );
      expect(await reason(early)).toBe("expired");
      const bad = await signVerdict(
        { privateKey, alg },
        { ...verdictClaims, verdict: { ...VERDICT, rationale: "" } },
      );
      expect(await reason(bad)).toBe("malformed");
    });

  it("refuses to look up an attempt nobody was sent, and never records for it", async () => {
    const store = {
      getPlan: async () => null,
      getJob: async () => null,
    } as never;
    expect(
      await acceptVerdict(
        {
          store,
          scheduler: {} as never,
          clock: { now: () => NOW },
          stacks: () => undefined,
        },
        { planId: "p1", reviewer: "planreview", jws: "a.b.c", keys: undefined },
      ),
    ).toEqual({ status: "unknown" });
  });
});
