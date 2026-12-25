/**
 * The managed review protocol (ARCHITECTURE.md, "Managed reviewers (S11a)"): what Seifert sends a
 * reviewer, and what the reviewer sends back. Web-standard only (WebCrypto, TextEncoder).
 *
 * **The request** is one JSON object `{ request, hmac?, bundle }`, the same for every adapter (an
 * HTTP body, a Lambda event):
 *
 * - `bundle`: the review bundle's JSON text; `request.bundleDigest` is SHA-256 over its UTF-8 bytes,
 *   so a reviewer checks the bundle without any canonical form.
 * - `request`, with `auth: signature`: a compact JWS (ES256, `typ` {@link REQUEST_TYPE}, the
 *   deployment signer's `kid`) over the {@link ReviewRequestClaims}; Seifert publishes the public
 *   keys at `GET /v1/keys`. With `auth: hmac`: the claims' JSON text, and `hmac` is
 *   `v1=<hex HMAC-SHA-256(key, request)>` with a key shared with the reviewer.
 * - The claims bind the plan, the reviewer (`aud` `reviewer:<name>`), the attempt (a random,
 *   secret key), the bundle digest, the callback URL and the deadline (`exp`); a reviewer refuses
 *   an expired request or one for another audience.
 *
 * **The verdict** is a compact JWS (`typ` {@link VERDICT_TYPE}, ES256 or EdDSA) signed by the
 * reviewer's own key, over `{ planId, reviewer, attemptKey, bundleDigest, issuedAt, verdict }`,
 * POSTed as `{ verdict: "<jws>" }` to the request's `callbackUrl`. Seifert checks it against the
 * reviewer's public keys from the deployment ({@link verifyVerdict}): unsigned, wrongly signed,
 * for another plan, reviewer, attempt or bundle, or late is an abstention with that reason.
 */

import {
  abstained,
  type ReviewOutcome,
  type ReviewRequestClaims,
  type Verdict,
  type VerdictKey,
  type VerdictKeys,
  verdictSchema,
} from "./reviewer.js";
import { base64Url, type SeifertPublicJwk } from "./seifert-jwt.js";
import type { TokenSigner } from "./token-signer.js";

export const REQUEST_TYPE = "seifert-review-request+jwt";
export const VERDICT_TYPE = "seifert-review-verdict+jwt";
/** A verdict JWS longer than this is refused unread. */
export const MAX_VERDICT_JWS_BYTES = 64 * 1024;
/** Clock skew tolerated between Seifert and a reviewer. */
const SKEW_SEC = 60;

const utf8 = (text: string) => new TextEncoder().encode(text);
const hex = (bytes: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
  const padded = text.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** `sha256:<hex>` of a text's UTF-8 bytes. */
export async function bundleDigestOf(text: string): Promise<string> {
  return `sha256:${hex(await crypto.subtle.digest("SHA-256", utf8(text)))}`;
}

/** A random, unguessable attempt key (32 bytes, base64url). */
export function newAttemptKey(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** How an adapter authenticates its requests. */
export type RequestAuth =
  | { kind: "signature"; signer: TokenSigner }
  | { kind: "hmac"; key: Uint8Array };

async function hmac(key: Uint8Array, text: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return `v1=${hex(await crypto.subtle.sign("HMAC", cryptoKey, utf8(text)))}`;
}

/** The request's JSON text, signed or MACed. */
export async function encodeReviewRequest(
  auth: RequestAuth,
  claims: ReviewRequestClaims,
  bundle: string,
): Promise<string> {
  if (auth.kind === "hmac") {
    const request = JSON.stringify(claims);
    return JSON.stringify({
      request,
      hmac: await hmac(auth.key, request),
      bundle,
    });
  }
  const header = { alg: "ES256", typ: REQUEST_TYPE, kid: auth.signer.kid };
  const input = `${base64Url(utf8(JSON.stringify(header)))}.${base64Url(utf8(JSON.stringify(claims)))}`;
  const signature = await auth.signer.sign(utf8(input));
  if (signature.length !== 64)
    throw new Error("A TokenSigner must return a raw 64-byte ES256 signature");
  return JSON.stringify({
    request: `${input}.${base64Url(signature)}`,
    bundle,
  });
}

const ctEqual = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

function claimsOk(
  claims: unknown,
  nowSec: number,
): claims is ReviewRequestClaims {
  if (claims === null || typeof claims !== "object") return false;
  const c = claims as Record<string, unknown>;
  for (const key of [
    "iss",
    "aud",
    "planId",
    "reviewer",
    "attemptKey",
    "bundleDigest",
    "callbackUrl",
  ])
    if (typeof c[key] !== "string") return false;
  if (typeof c.iat !== "number" || typeof c.exp !== "number") return false;
  return c.iat <= nowSec + SKEW_SEC && nowSec <= c.exp + SKEW_SEC;
}

/**
 * The reviewer's side of a request (for reviewers built on this package and for tests): check
 * its signature (or MAC), its audience, its deadline and the bundle's digest. Fails closed.
 */
export async function verifyReviewRequest(
  body: string,
  trust: {
    /** Seifert's public keys (`GET /v1/keys`), for `auth: signature`. */
    jwks?: { keys: readonly SeifertPublicJwk[] };
    /** The shared key, for `auth: hmac`. */
    hmacKey?: Uint8Array;
    /** `reviewer:<name>`: the audience this reviewer answers to. */
    audience: string;
    now: number;
  },
): Promise<
  | { ok: true; claims: ReviewRequestClaims; bundle: string }
  | { ok: false; reason: string }
> {
  let parsed: { request?: unknown; hmac?: unknown; bundle?: unknown };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  if (typeof parsed.request !== "string" || typeof parsed.bundle !== "string")
    return { ok: false, reason: "no request or bundle" };
  const nowSec = Math.floor(trust.now / 1000);
  let claims: unknown;
  if (parsed.hmac !== undefined) {
    if (!trust.hmacKey || typeof parsed.hmac !== "string")
      return { ok: false, reason: "no HMAC key" };
    if (!ctEqual(parsed.hmac, await hmac(trust.hmacKey, parsed.request)))
      return { ok: false, reason: "bad HMAC" };
    try {
      claims = JSON.parse(parsed.request);
    } catch {
      return { ok: false, reason: "bad claims" };
    }
  } else {
    const parts = parsed.request.split(".");
    if (parts.length !== 3 || !trust.jwks)
      return { ok: false, reason: "not a signed request" };
    try {
      const header = JSON.parse(
        new TextDecoder().decode(fromBase64Url(parts[0] as string)),
      ) as { alg?: unknown; typ?: unknown; kid?: unknown };
      if (header.alg !== "ES256" || header.typ !== REQUEST_TYPE)
        return { ok: false, reason: "wrong header" };
      const key = trust.jwks.keys.find((k) => k.kid === header.kid);
      if (!key) return { ok: false, reason: "unknown key" };
      const ok = await verifyWith(
        { kty: "EC", crv: "P-256", x: key.x, y: key.y },
        "ES256",
        utf8(`${parts[0]}.${parts[1]}`),
        fromBase64Url(parts[2] as string),
      );
      if (!ok) return { ok: false, reason: "bad signature" };
      claims = JSON.parse(
        new TextDecoder().decode(fromBase64Url(parts[1] as string)),
      );
    } catch {
      return { ok: false, reason: "malformed request" };
    }
  }
  if (!claimsOk(claims, nowSec))
    return { ok: false, reason: "bad or expired claims" };
  if (claims.aud !== trust.audience)
    return { ok: false, reason: "another audience" };
  if ((await bundleDigestOf(parsed.bundle)) !== claims.bundleDigest)
    return { ok: false, reason: "bundle digest mismatch" };
  return { ok: true, claims, bundle: parsed.bundle };
}

/** What a reviewer signs. */
export interface VerdictClaims {
  planId: string;
  reviewer: string;
  attemptKey: string;
  bundleDigest: string;
  /** Unix seconds. */
  issuedAt: number;
  verdict: Verdict;
}

async function verifyWith(
  jwk: JsonWebKey,
  alg: "ES256" | "EdDSA",
  input: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const algorithm =
    alg === "ES256"
      ? { name: "ECDSA", namedCurve: "P-256" }
      : { name: "Ed25519" };
  const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, [
    "verify",
  ]);
  return crypto.subtle.verify(
    alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "Ed25519" },
    key,
    signature as BufferSource,
    input as BufferSource,
  );
}

/**
 * Something that signs a verdict's JWS signing input: a WebCrypto key, or a key that never leaves
 * its keeper (the reference reviewer's KMS key). ES256 signatures are raw `r || s` (64 bytes).
 */
export interface VerdictSigner {
  alg: "ES256" | "EdDSA";
  kid?: string;
  sign(input: Uint8Array): Promise<Uint8Array>;
}

/** Sign a verdict with a {@link VerdictSigner} (the reference reviewer's side). */
export async function signVerdictWith(
  signer: VerdictSigner,
  claims: VerdictClaims,
): Promise<string> {
  const header = {
    alg: signer.alg,
    typ: VERDICT_TYPE,
    ...(signer.kid ? { kid: signer.kid } : {}),
  };
  const input = `${base64Url(utf8(JSON.stringify(header)))}.${base64Url(utf8(JSON.stringify(claims)))}`;
  const signature = await signer.sign(utf8(input));
  if (signer.alg === "ES256" && signature.length !== 64)
    throw new Error("An ES256 verdict signature must be raw r || s (64 bytes)");
  return `${input}.${base64Url(signature)}`;
}

/** Sign a verdict with a WebCrypto private key (a reviewer's side; tests use it). */
export async function signVerdict(
  key: { privateKey: CryptoKey; alg: "ES256" | "EdDSA"; kid?: string },
  claims: VerdictClaims,
): Promise<string> {
  return signVerdictWith(
    {
      alg: key.alg,
      ...(key.kid ? { kid: key.kid } : {}),
      sign: async (input) =>
        new Uint8Array(
          await crypto.subtle.sign(
            key.alg === "ES256"
              ? { name: "ECDSA", hash: "SHA-256" }
              : { name: "Ed25519" },
            key.privateKey,
            input as BufferSource,
          ),
        ),
    },
    claims,
  );
}

/** The attempt key a verdict claims, read without verifying (to find the attempt it answers). */
export function claimedAttempt(jws: unknown): string | undefined {
  if (typeof jws !== "string" || jws.length > MAX_VERDICT_JWS_BYTES)
    return undefined;
  const parts = jws.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(
      new TextDecoder().decode(fromBase64Url(parts[1] as string)),
    ) as { attemptKey?: unknown };
    return typeof payload.attemptKey === "string"
      ? payload.attemptKey
      : undefined;
  } catch {
    return undefined;
  }
}

function keyJwk(key: VerdictKey): JsonWebKey {
  return key.kty === "EC"
    ? { kty: "EC", crv: "P-256", x: key.x, y: key.y }
    : { kty: "OKP", crv: "Ed25519", x: key.x };
}

/**
 * Check a verdict against the attempt it answers. Every failure is an abstention with its reason
 * (never an approval); only a verdict signed by one of the reviewer's keys, for exactly this
 * plan, reviewer, attempt and bundle, issued and delivered within the review's time, and of the
 * verdict schema, is the reviewer's verdict.
 */
export async function verifyVerdict(
  jws: unknown,
  options: {
    keys: VerdictKeys;
    expected: {
      planId: string;
      reviewer: string;
      attemptKey: string;
      bundleDigest: string;
    };
    /** Epoch ms: now, when the attempt was requested, when it is due. */
    now: number;
    requestedAt: number;
    expiresAt: number;
  },
): Promise<ReviewOutcome> {
  if (typeof jws !== "string" || jws.length > MAX_VERDICT_JWS_BYTES)
    return abstained("unsigned", "the verdict is not a compact JWS");
  const parts = jws.split(".");
  if (parts.length !== 3) return abstained("unsigned", "not a compact JWS");
  let header: { alg?: unknown; typ?: unknown; kid?: unknown };
  let payload: Record<string, unknown>;
  let signature: Uint8Array;
  try {
    header = JSON.parse(
      new TextDecoder().decode(fromBase64Url(parts[0] as string)),
    ) as typeof header;
    payload = JSON.parse(
      new TextDecoder().decode(fromBase64Url(parts[1] as string)),
    ) as Record<string, unknown>;
    signature = fromBase64Url(parts[2] as string);
  } catch {
    return abstained("unsigned", "the JWS does not decode");
  }
  if (header.typ !== VERDICT_TYPE)
    return abstained("signature", `typ must be ${VERDICT_TYPE}`);
  if (header.alg !== "ES256" && header.alg !== "EdDSA")
    return abstained("signature", "alg must be ES256 or EdDSA");
  const alg = header.alg;
  const candidates = options.keys.keys.filter(
    (k) =>
      (alg === "ES256" ? k.kty === "EC" : k.kty === "OKP") &&
      (header.kid === undefined || k.kid === undefined || k.kid === header.kid),
  );
  const input = utf8(`${parts[0]}.${parts[1]}`);
  let verified = false;
  for (const key of candidates)
    try {
      if (await verifyWith(keyJwk(key), alg, input, signature)) {
        verified = true;
        break;
      }
    } catch {
      // A key WebCrypto cannot import verifies nothing.
    }
  if (!verified)
    return abstained("signature", "not signed by one of the reviewer's keys");
  const e = options.expected;
  for (const field of [
    "planId",
    "reviewer",
    "attemptKey",
    "bundleDigest",
  ] as const)
    if (payload[field] !== e[field])
      return abstained("mismatch", `${field} is not this attempt's`);
  const issuedAt = payload.issuedAt;
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt))
    return abstained("malformed", "issuedAt is missing");
  if (
    options.now > options.expiresAt ||
    issuedAt * 1000 > options.expiresAt + SKEW_SEC * 1000 ||
    issuedAt * 1000 < options.requestedAt - SKEW_SEC * 1000
  )
    return abstained("expired", "the verdict is outside the review's time");
  const parsed = verdictSchema.safeParse(payload.verdict);
  if (!parsed.success)
    return abstained(
      "malformed",
      parsed.error.issues
        .slice(0, 3)
        .map((i) => `verdict.${i.path.join(".")}: ${i.message}`)
        .join("; "),
    );
  return parsed.data.decision === "abstain"
    ? { verdict: parsed.data, abstain: { reason: "reviewer" } }
    : { verdict: parsed.data };
}
