import { base64ToBytes, bytesToBase64 } from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";
import { kmsVerdictKey } from "./keys.js";

/** Raw `r || s` as DER (what KMS returns). */
function der(raw: Uint8Array): Uint8Array {
  const int = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let v = bytes.slice(i);
    if ((v[0] as number) & 0x80) v = Uint8Array.from([0, ...v]);
    return [0x02, v.length, ...v];
  };
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
  return Uint8Array.from([0x30, body.length, ...body]);
}

describe("the KMS verdict key", () => {
  it("signs the SHA-256 digest of a verdict of any size with MessageType DIGEST", async () => {
    const pair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const spki = new Uint8Array(
      await crypto.subtle.exportKey("spki", pair.publicKey),
    );
    const input = new TextEncoder().encode("x".repeat(10_000));
    const targets: string[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url, init);
      const target = request.headers.get("x-amz-target") as string;
      targets.push(target);
      const body = (await request.json()) as Record<string, string>;
      if (target === "TrentService.GetPublicKey")
        return Response.json({
          KeySpec: "ECC_NIST_P256",
          KeyUsage: "SIGN_VERIFY",
          PublicKey: bytesToBase64(spki),
        });
      expect(body.MessageType).toBe("DIGEST");
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", input),
      );
      expect(base64ToBytes(body.Message as string)).toEqual(digest);
      const raw = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          pair.privateKey,
          input,
        ),
      );
      return Response.json({ Signature: bytesToBase64(der(raw)) });
    }) as typeof globalThis.fetch;
    const key = await kmsVerdictKey(
      "arn:aws:kms:ap-northeast-1:111111111111:key/k",
      {
        region: "ap-northeast-1",
        credentials: () => ({ accessKeyId: "AKID", secretAccessKey: "s" }),
        fetch,
      },
    );
    const signature = await key.signer.sign(input);
    expect(signature).toHaveLength(64);
    expect(key.publicKey).toMatchObject({ kty: "EC", alg: "ES256" });
    expect(targets).toEqual(["TrentService.GetPublicKey", "TrentService.Sign"]);
  });
});
