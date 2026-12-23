import { base64ToBytes, bytesToBase64 } from "@moriyoshi/seifert-core";

/**
 * An offline fake of the KMS JSON 1.1 API for `Encrypt`, `Decrypt` and `GenerateMac`, behind a
 * `fetch` function. Each key is a real local key: a symmetric key seals with AES-GCM and binds the
 * encryption context as additional data (as KMS binds it), an HMAC key MACs with HMAC-SHA-256.
 * A ciphertext names its key, so `Decrypt` with another `KeyId` fails as KMS does
 * (`IncorrectKeyException`). Requests must carry a SigV4 `Authorization` header; the signature
 * itself is not checked.
 */
export interface FakeKmsCall {
  action: string;
  body: Record<string, unknown>;
}

interface SymmetricKey {
  kind: "symmetric";
  id: number;
  aes: CryptoKey;
}
interface MacKey {
  kind: "mac";
  hmac: CryptoKey;
}

const error = (type: string, status = 400) =>
  new Response(JSON.stringify({ __type: type, message: type }), {
    status,
    headers: { "content-type": "application/x-amz-json-1.1" },
  });
const ok = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/x-amz-json-1.1" },
  });
const canonical = (context: Record<string, string>) =>
  new TextEncoder().encode(
    JSON.stringify(
      Object.keys(context)
        .sort()
        .map((k) => [k, context[k]]),
    ),
  );

export async function fakeKms(options: { keyArn: string; macKeyArn: string }) {
  const calls: FakeKmsCall[] = [];
  const state: { denyDecrypt: boolean } = { denyDecrypt: false };
  const keys = new Map<string, SymmetricKey | MacKey>();
  keys.set(options.keyArn, {
    kind: "symmetric",
    id: 1,
    aes: await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
  });
  keys.set(options.macKeyArn, {
    kind: "mac",
    hmac: await crypto.subtle.generateKey(
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    ),
  });
  const byId = new Map<number, string>([[1, options.keyArn]]);

  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "))
      return error("UnrecognizedClientException");
    const action =
      headers.get("x-amz-target")?.replace(/^TrentService\./, "") ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<
      string,
      unknown
    >;
    calls.push({ action, body });
    const key = keys.get(String(body.KeyId));
    if (!key) return error("NotFoundException");
    const context = (body.EncryptionContext ?? {}) as Record<string, string>;
    if (action === "Encrypt") {
      if (key.kind !== "symmetric") return error("InvalidKeyUsageException");
      const plaintext = base64ToBytes(String(body.Plaintext));
      if (!plaintext.length || plaintext.length > 4096)
        return error("ValidationException");
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: canonical(context) },
          key.aes,
          plaintext as BufferSource,
        ),
      );
      const blob = new Uint8Array(1 + 12 + sealed.length);
      blob[0] = key.id;
      blob.set(iv, 1);
      blob.set(sealed, 13);
      return ok({
        CiphertextBlob: bytesToBase64(blob),
        KeyId: options.keyArn,
        EncryptionAlgorithm: "SYMMETRIC_DEFAULT",
      });
    }
    if (action === "Decrypt") {
      if (state.denyDecrypt) return error("AccessDeniedException");
      let blob: Uint8Array;
      try {
        blob = base64ToBytes(String(body.CiphertextBlob));
      } catch {
        return error("InvalidCiphertextException");
      }
      const owner = byId.get(blob[0] ?? 0);
      if (!owner || blob.length < 29)
        return error("InvalidCiphertextException");
      if (owner !== body.KeyId) return error("IncorrectKeyException");
      if (key.kind !== "symmetric") return error("InvalidKeyUsageException");
      try {
        const plaintext = new Uint8Array(
          await crypto.subtle.decrypt(
            {
              name: "AES-GCM",
              iv: blob.slice(1, 13),
              additionalData: canonical(context),
            },
            key.aes,
            blob.slice(13),
          ),
        );
        return ok({
          Plaintext: bytesToBase64(plaintext),
          KeyId: options.keyArn,
          EncryptionAlgorithm: "SYMMETRIC_DEFAULT",
        });
      } catch {
        return error("InvalidCiphertextException");
      }
    }
    if (action === "GenerateMac") {
      if (key.kind !== "mac") return error("InvalidKeyUsageException");
      if (body.MacAlgorithm !== "HMAC_SHA_256")
        return error("ValidationException");
      const message = base64ToBytes(String(body.Message));
      const mac = new Uint8Array(
        await crypto.subtle.sign("HMAC", key.hmac, message as BufferSource),
      );
      return ok({
        Mac: bytesToBase64(mac),
        KeyId: options.macKeyArn,
        MacAlgorithm: "HMAC_SHA_256",
      });
    }
    return error("UnknownOperationException");
  };
  return { fetch, calls, state };
}
