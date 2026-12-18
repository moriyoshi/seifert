// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/errtraq-jwt.ts (signing helpers; mintErrtraqJwt removed)
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
/**
 * Seifert-signed JWTs: an ES256 key (held by the operator, a secret, or a KMS behind a
 * `TokenSigner`) signs short-lived tokens, and verifiers trust the public half through an inline
 * key set. WebCrypto only, so it runs wherever the verifier does.
 * TODO(S2): the claim set of Seifert tokens and the `seifert` issuer preset.
 */
import type { TokenSigner } from "./token-signer.js";

// Type aliases (not interfaces): they stay assignable to the settings' `Record<string, unknown>` keys.
export type SeifertPublicJwk = {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  kid: string;
  alg: "ES256";
  use: "sig";
};
export type SeifertPrivateJwk = SeifertPublicJwk & { d: string };
export interface SeifertKeyPair {
  /** Secret: written to a private file or a secret store, never logged. */
  privateJwk: SeifertPrivateJwk;
  /** What goes into a verifier's inline `jwks`. */
  publicJwks: { keys: [SeifertPublicJwk] };
}

/** Unpadded base64url, as JOSE writes it. */
export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
const utf8 = (value: string) => new TextEncoder().encode(value);

/** RFC 7638 thumbprint of the public half, shortened: a stable, collision-resistant `kid`. */
export async function thumbprintKid(jwk: {
  crv: string;
  x: string;
  y: string;
}) {
  const canonical = `{"crv":"${jwk.crv}","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`;
  const digest = await crypto.subtle.digest("SHA-256", utf8(canonical));
  return base64Url(new Uint8Array(digest)).slice(0, 16);
}

/** A new ES256 key pair with a thumbprint `kid`. */
export async function generateSeifertKeyPair(): Promise<SeifertKeyPair> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as {
    crv: "P-256";
    x: string;
    y: string;
    d: string;
  };
  const kid = await thumbprintKid(jwk);
  const publicJwk: SeifertPublicJwk = {
    kty: "EC",
    crv: "P-256",
    x: jwk.x,
    y: jwk.y,
    kid,
    alg: "ES256",
    use: "sig",
  };
  return {
    privateJwk: { ...publicJwk, d: jwk.d },
    publicJwks: { keys: [publicJwk] },
  };
}

/** The public key set belonging to a private JWK, for configuring or rotating an issuer. */
export function publicJwksOf(privateJwk: SeifertPrivateJwk): {
  keys: [SeifertPublicJwk];
} {
  const { d: _secret, ...publicJwk } = privateJwk;
  return { keys: [publicJwk] };
}

/** Validate the shape of a private JWK read from a file; never echoes its contents. */
export function parseSeifertPrivateJwk(value: unknown): SeifertPrivateJwk {
  const jwk = value as Partial<SeifertPrivateJwk> | null;
  if (
    !jwk ||
    typeof jwk !== "object" ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" ||
    typeof jwk.d !== "string" ||
    typeof jwk.kid !== "string" ||
    !jwk.kid
  )
    throw new Error(
      "Not a Seifert ES256 private key (expected kty EC, crv P-256, x, y, d, kid)",
    );
  return {
    kty: "EC",
    crv: "P-256",
    x: jwk.x,
    y: jwk.y,
    d: jwk.d,
    kid: jwk.kid,
    alg: "ES256",
    use: "sig",
  };
}

/** A `TokenSigner` over an in-process private JWK (WebCrypto; the key is imported once, non-extractable). */
export async function createJwkTokenSigner(
  privateJwk: SeifertPrivateJwk,
): Promise<TokenSigner> {
  const key = await crypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  return {
    kid: privateJwk.kid,
    alg: "ES256",
    async sign(signingInput) {
      return new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          new Uint8Array(signingInput),
        ),
      );
    },
  };
}

// SubjectPublicKeyInfo prefix of an uncompressed P-256 public key: SEQUENCE { SEQUENCE { id-ecPublicKey,
// prime256v1 }, BIT STRING { 0x04 || x || y } }. Anything else (another curve, a compressed point) differs.
const P256_SPKI_PREFIX = Uint8Array.of(
  0x30,
  0x59,
  0x30,
  0x13,
  0x06,
  0x07,
  0x2a,
  0x86,
  0x48,
  0xce,
  0x3d,
  0x02,
  0x01,
  0x06,
  0x08,
  0x2a,
  0x86,
  0x48,
  0xce,
  0x3d,
  0x03,
  0x01,
  0x07,
  0x03,
  0x42,
  0x00,
);

/**
 * The public JWK (with a thumbprint `kid`) of a DER SubjectPublicKeyInfo holding a P-256 key, which is
 * what AWS KMS `GetPublicKey` returns and what a Cloud KMS PEM wraps. Rejects every other key type and
 * points that are not on the curve (WebCrypto validates the point on import).
 */
export async function publicJwkFromSpki(
  spki: Uint8Array,
): Promise<SeifertPublicJwk> {
  if (
    spki.length !== P256_SPKI_PREFIX.length + 65 ||
    P256_SPKI_PREFIX.some((byte, i) => spki[i] !== byte) ||
    spki[P256_SPKI_PREFIX.length] !== 0x04
  )
    throw new Error("Not an uncompressed P-256 SubjectPublicKeyInfo");
  const key = await crypto.subtle.importKey(
    "spki",
    new Uint8Array(spki),
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );
  const jwk = (await crypto.subtle.exportKey("jwk", key)) as {
    x: string;
    y: string;
  };
  return {
    kty: "EC",
    crv: "P-256",
    x: jwk.x,
    y: jwk.y,
    kid: await thumbprintKid({ crv: "P-256", x: jwk.x, y: jwk.y }),
    alg: "ES256",
    use: "sig",
  };
}

/** Verify a raw 64-byte ES256 signature over `signingInput` with a public JWK. */
export async function verifyEs256Signature(
  publicJwk: SeifertPublicJwk,
  signingInput: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new Uint8Array(signature),
    new Uint8Array(signingInput),
  );
}

/** Sign arbitrary claims with an ES256 private JWK (`typ` JWT, the key's `kid`). */
export async function signJwt(
  privateJwk: SeifertPrivateJwk,
  claims: Record<string, unknown>,
): Promise<string> {
  return signJwtWithSigner(await createJwkTokenSigner(privateJwk), claims);
}

/** Sign arbitrary claims through a `TokenSigner` (`typ` JWT, the signer's `kid`, `alg` ES256). */
export async function signJwtWithSigner(
  signer: TokenSigner,
  claims: Record<string, unknown>,
): Promise<string> {
  const header = { alg: signer.alg, typ: "JWT", kid: signer.kid };
  const signingInput = `${base64Url(utf8(JSON.stringify(header)))}.${base64Url(utf8(JSON.stringify(claims)))}`;
  const signature = await signer.sign(utf8(signingInput));
  if (signature.length !== 64)
    throw new Error("A TokenSigner must return a raw 64-byte ES256 signature");
  return `${signingInput}.${base64Url(signature)}`;
}
