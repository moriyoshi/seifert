// Copied from packages/adapters/source-github-app/src/app-jwt.ts (Seifert's own code; adapters do not
// depend on each other, so the notifier keeps its own copy).
/**
 * GitHub App authentication with WebCrypto only: the App's private key (the PEM GitHub issues,
 * PKCS#1 `RSA PRIVATE KEY`, or PKCS#8 `PRIVATE KEY`) and the short RS256 JWT GitHub exchanges for
 * installation tokens.
 */

const PEM =
  /^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n?-----END \1-----\s*$/;

function base64Decode(text: string): Uint8Array {
  const binary = atob(text.replace(/[\r\n]/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest >>>= 8) bytes.unshift(rest & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, content: Uint8Array): Uint8Array {
  const length = derLength(content.length);
  const out = new Uint8Array(1 + length.length + content.length);
  out[0] = tag;
  out.set(length, 1);
  out.set(content, 1 + length.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** `AlgorithmIdentifier { rsaEncryption, NULL }`. */
const RSA_ALGORITHM = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]);

/** Wrap a PKCS#1 `RSAPrivateKey` in a PKCS#8 `PrivateKeyInfo`, which WebCrypto imports. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  return der(
    0x30,
    concat(new Uint8Array([0x02, 0x01, 0x00]), RSA_ALGORITHM, der(0x04, pkcs1)),
  );
}

/** Import the App's private key for RS256 signing. Encrypted or non-RSA keys are refused. */
export async function importAppPrivateKey(pem: string): Promise<CryptoKey> {
  const match = PEM.exec(pem.trim());
  if (!match)
    throw new Error(
      "the GitHub App private key must be an unencrypted PEM (RSA PRIVATE KEY or PRIVATE KEY)",
    );
  const body = base64Decode(match[2] as string);
  const pkcs8 = match[1] === "RSA PRIVATE KEY" ? pkcs1ToPkcs8(body) : body;
  return crypto.subtle.importKey(
    "pkcs8",
    pkcs8 as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * The App JWT: `iss` is the App ID (or client ID), `iat` 60 s in the past against clock drift,
 * `exp` 9 minutes ahead (GitHub allows at most 10).
 */
export async function appJwt(
  key: CryptoKey,
  issuer: string | number,
  nowMs: number,
): Promise<string> {
  const now = Math.floor(nowMs / 1000);
  const encoder = new TextEncoder();
  const header = base64Url(
    encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })),
  );
  const payload = base64Url(
    encoder.encode(
      JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(issuer) }),
    ),
  );
  const input = `${header}.${payload}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      encoder.encode(input) as BufferSource,
    ),
  );
  return `${input}.${base64Url(signature)}`;
}
