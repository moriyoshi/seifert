// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/testing/src/fake-kms.ts (AWS KMS only)
// and joseToDer from packages/testing/src/p256-digest.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import { base64ToBytes, bytesToBase64 } from "@moriyoshi/seifert-core";

/**
 * In-process fake KMS endpoints for the signer adapters. Each owns a real local P-256 key and signs
 * with it, so the adapters' output is verified by WebCrypto exactly as the API would. They are
 * `fetch` implementations: pass `fetch` to the adapter and no network is touched.
 */
export interface FakeKmsFaults {
  /** Return a signature made by another key (the adapter's self check must catch it). */
  wrongKey?: boolean;
  /** Flip a bit in the DER signature. */
  corrupt?: boolean;
  /** Fail the next calls with this HTTP status and error body. */
  failWith?: { status: number; body: unknown };
}
export interface FakeKms {
  fetch: typeof fetch;
  /** DER SubjectPublicKeyInfo of the key. */
  spki: Uint8Array;
  faults: FakeKmsFaults;
  /** Every request seen: URL, headers and parsed body. */
  requests: { url: string; method: string; headers: Headers; body: unknown }[];
}

async function newKey() {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  return {
    spki: new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)),
    sign: async (message: Uint8Array) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          pair.privateKey,
          new Uint8Array(message),
        ),
      ),
  };
}
const json = (status: number, body: unknown, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
async function bodyOf(
  init: RequestInit | undefined,
  input: Request | string | URL,
) {
  const raw =
    typeof init?.body === "string"
      ? init.body
      : input instanceof Request
        ? await input.text()
        : "";
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
}
function tamper(der: Uint8Array, faults: FakeKmsFaults): Uint8Array {
  if (!faults.corrupt) return der;
  const copy = der.slice();
  copy[copy.length - 1] = (copy[copy.length - 1] as number) ^ 0x01;
  return copy;
}

/** AWS KMS JSON 1.1 API: `TrentService.Sign` (RAW, ECDSA_SHA_256) and `GetPublicKey`. */
export async function createFakeAwsKms(options: {
  keyArn: string;
  /** Overrides what GetPublicKey reports, to test refusal of unsuitable keys. */
  keySpec?: string;
  keyUsage?: string;
}): Promise<FakeKms> {
  const key = await newKey();
  const other = await newKey();
  const faults: FakeKmsFaults = {};
  const requests: FakeKms["requests"] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const headers = new Headers(init?.headers ?? request?.headers);
    const url = String(request?.url ?? input);
    const body = await bodyOf(init, input);
    requests.push({ url, method: init?.method ?? "GET", headers, body });
    const authorization = headers.get("authorization") ?? "";
    if (
      !/^AWS4-HMAC-SHA256 Credential=[^/]+\/\d{8}\/[a-z0-9-]+\/kms\/aws4_request,/.test(
        authorization,
      )
    )
      return json(403, { __type: "InvalidSignatureException" });
    if (faults.failWith)
      return json(faults.failWith.status, faults.failWith.body);
    const target = headers.get("x-amz-target");
    const keyId = body?.KeyId;
    if (keyId !== options.keyArn)
      return json(400, { __type: "NotFoundException", message: "no such key" });
    if (target === "TrentService.GetPublicKey")
      return json(200, {
        KeyId: options.keyArn,
        PublicKey: bytesToBase64(key.spki),
        KeySpec: options.keySpec ?? "ECC_NIST_P256",
        KeyUsage: options.keyUsage ?? "SIGN_VERIFY",
        SigningAlgorithms: ["ECDSA_SHA_256"],
      });
    if (target === "TrentService.Sign") {
      if (
        body?.MessageType !== "RAW" ||
        body.SigningAlgorithm !== "ECDSA_SHA_256" ||
        typeof body.Message !== "string"
      )
        return json(400, { __type: "ValidationException" });
      const message = base64ToBytes(body.Message);
      if (message.length > 4096)
        return json(400, { __type: "ValidationException" });
      const raw = await (faults.wrongKey ? other : key).sign(message);
      return json(200, {
        KeyId: options.keyArn,
        SigningAlgorithm: "ECDSA_SHA_256",
        Signature: bytesToBase64(tamper(joseToDer(raw), faults)),
      });
    }
    return json(400, { __type: "UnknownOperationException" });
  };
  return { fetch: fakeFetch, spki: key.spki, faults, requests };
}

/** The DER `ECDSA-Sig-Value` of a raw 64-byte JOSE signature, as KMS returns it. */
export function joseToDer(raw: Uint8Array): Uint8Array {
  const integer = (half: Uint8Array) => {
    let start = 0;
    while (start < half.length - 1 && half[start] === 0) start++;
    const body = half.subarray(start);
    const padded =
      (body[0] as number) & 0x80 ? Uint8Array.of(0, ...body) : body;
    return Uint8Array.of(0x02, padded.length, ...padded);
  };
  const body = Uint8Array.of(
    ...integer(raw.subarray(0, 32)),
    ...integer(raw.subarray(32)),
  );
  return Uint8Array.of(
    0x30,
    ...(body.length >= 0x80 ? [0x81] : []),
    body.length,
    ...body,
  );
}
