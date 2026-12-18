// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/adapters/signer-secret/src/index.test.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import {
  generateSeifertKeyPair,
  type SecretSource,
  signJwtWithSigner,
} from "@moriyoshi/seifert-core";
import { tokenSignerContract } from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { create, manifest } from "./index.js";

async function harness() {
  const pair = await generateSeifertKeyPair();
  const signer = await create({}, { jwk: JSON.stringify(pair.privateJwk) });
  return { signer, publicJwk: signer.publicJwk, pair };
}

tokenSignerContract("signer-secret (jwk text)", harness);
tokenSignerContract("signer-secret (secret source)", async () => {
  const pair = await generateSeifertKeyPair();
  const secretSource: SecretSource = {
    read: async (id) => {
      if (id !== "signer/key") throw new Error("no such secret");
      return JSON.stringify(pair.privateJwk);
    },
  };
  const signer = await create({ secretId: "signer/key" }, { secretSource });
  return { signer, publicJwk: signer.publicJwk };
});

describe("signer-secret", () => {
  it("declares its manifest and keeps the key's own kid", async () => {
    expect(manifest).toMatchObject({ id: "signer-secret", kind: "signer" });
    const { signer, pair } = await harness();
    expect(signer.kid).toBe(pair.privateJwk.kid);
    expect(JSON.stringify(signer.publicJwk)).not.toContain(pair.privateJwk.d);
    const token = await signJwtWithSigner(signer, { iss: "seifert:demo" });
    expect(token.split(".")).toHaveLength(3);
  });
  it("rejects bad configuration without echoing the key", async () => {
    const pair = await generateSeifertKeyPair();
    const text = JSON.stringify(pair.privateJwk);
    await expect(create({})).rejects.toThrow(/secretId/);
    await expect(create({ secretId: "x" }, { jwk: text })).rejects.toThrow(
      /either/,
    );
    await expect(create({}, { jwk: "{not json" })).rejects.toThrow(
      /not valid JSON/,
    );
    const broken = { ...pair.privateJwk, d: "AAAA" };
    const failure = await create({}, { jwk: JSON.stringify(broken) }).then(
      () => undefined,
      (error: Error) => error,
    );
    expect(failure?.message).not.toContain(pair.privateJwk.d);
    await expect(
      create({}, { jwk: JSON.stringify({ kty: "RSA" }) }),
    ).rejects.toThrow(/Not a Seifert ES256 private key/);
  });
  it("detects a JWK whose halves do not match", async () => {
    const a = await generateSeifertKeyPair();
    const b = await generateSeifertKeyPair();
    const mismatched = {
      ...a.privateJwk,
      x: b.privateJwk.x,
      y: b.privateJwk.y,
    };
    await expect(
      create({}, { jwk: JSON.stringify(mismatched) }),
    ).rejects.toThrow();
  });
});
