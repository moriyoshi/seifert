import {
  deriveAccess,
  sourceTokenContext,
  VaultError,
  validateDeployment,
} from "@moriyoshi/seifert-core";
import {
  exampleDeployment,
  runVaultContract,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { create, kmsVault } from "./index.js";
import { fakeKms } from "./test-support/fake-kms.js";

const credentials = () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
});
const KEY =
  "arn:aws:kms:ap-northeast-1:111111111111:key/11111111-1111-4111-8111-111111111111";
const MAC =
  "arn:aws:kms:ap-northeast-1:111111111111:key/22222222-2222-4222-8222-222222222222";

async function world(key = KEY, mac = MAC) {
  const kms = await fakeKms({ keyArn: key, macKeyArn: mac });
  const vault = create(
    { keyId: key, macKeyId: mac },
    { fetch: kms.fetch, credentials },
  );
  return { kms, vault };
}

runVaultContract("vault-kms", async () => {
  const a = await world();
  const b = await world(
    "arn:aws:kms:ap-northeast-1:111111111111:key/33333333-3333-4333-8333-333333333333",
    "arn:aws:kms:ap-northeast-1:111111111111:key/44444444-4444-4444-8444-444444444444",
  );
  return { vault: a.vault, other: b.vault, requests: () => a.kms.calls.length };
});

describe("vault-kms", () => {
  it("sends the documented KMS requests: context, pinned key, HMAC_SHA_256", async () => {
    const { kms, vault } = await world();
    const context = sourceTokenContext("job-1");
    const sealed = await vault.encrypt(
      new TextEncoder().encode("ghs_x"),
      context,
    );
    await vault.decrypt(sealed, context);
    await vault.fingerprintKey.mac(new Uint8Array(32));
    expect(kms.calls.map((c) => c.action)).toEqual([
      "Encrypt",
      "Decrypt",
      "GenerateMac",
    ]);
    expect(kms.calls[0]?.body).toMatchObject({
      KeyId: KEY,
      EncryptionContext: { jobId: "job-1", purpose: "source-token" },
      EncryptionAlgorithm: "SYMMETRIC_DEFAULT",
    });
    expect(kms.calls[1]?.body).toMatchObject({
      KeyId: KEY,
      CiphertextBlob: sealed,
      EncryptionContext: { jobId: "job-1", purpose: "source-token" },
    });
    expect(kms.calls[2]?.body).toMatchObject({
      KeyId: MAC,
      MacAlgorithm: "HMAC_SHA_256",
    });
  });

  it("maps KMS refusals to denied", async () => {
    const { kms, vault } = await world();
    const context = sourceTokenContext("job-1");
    const sealed = await vault.encrypt(new TextEncoder().encode("x"), context);
    kms.state.denyDecrypt = true;
    const error = await vault.decrypt(sealed, context).catch((e) => e);
    expect(error).toBeInstanceOf(VaultError);
    expect(error.code).toBe("denied");
  });

  it("refuses an operation whose key this role does not hold", async () => {
    const kms = await fakeKms({ keyArn: KEY, macKeyArn: MAC });
    const api = create({ keyId: KEY }, { fetch: kms.fetch, credentials });
    await expect(
      api.fingerprintKey.mac(new Uint8Array(32)),
    ).rejects.toMatchObject({
      code: "denied",
    });
    const macOnly = create(
      { macKeyId: MAC },
      { fetch: kms.fetch, credentials },
    );
    await expect(
      macOnly.encrypt(new Uint8Array([1]), sourceTokenContext("job-1")),
    ).rejects.toMatchObject({ code: "denied" });
    expect(kms.calls).toEqual([]);
    expect(() => create({})).toThrow();
    expect(() =>
      create({
        keyId: KEY,
        macKeyId: MAC.replace("ap-northeast-1", "us-east-1"),
      }),
    ).toThrow(/one region/);
  });

  it("validates in a deployment: the runner decrypts and MACs, other roles only encrypt", () => {
    const deployment = exampleDeployment();
    deployment.vault = kmsVault();
    expect(validateDeployment(deployment)).toEqual([]);
    const access = deriveAccess(deployment);
    const grants = access.grants.filter((g) => g.selection === "vault");
    expect(grants.map((g) => `${g.functionId}:${g.capability}`).sort()).toEqual(
      [
        "api:encrypt",
        "dashboard:encrypt",
        "runner:decrypt",
        "runner:mac",
        "shared:encrypt",
      ],
    );
    const bindings = access.bindings
      .filter((b) => b.selection === "vault")
      .map((b) => `${b.functionId}:${b.binding.name}`)
      .sort();
    expect(bindings).toContain("runner:SEIFERT_VAULT_MAC_KEY_ID");
    expect(bindings).not.toContain("api:SEIFERT_VAULT_MAC_KEY_ID");
  });
});
