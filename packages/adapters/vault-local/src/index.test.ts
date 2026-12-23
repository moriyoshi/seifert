import {
  bytesToBase64,
  deriveAccess,
  env,
  VaultError,
  validateDeployment,
  variable,
} from "@moriyoshi/seifert-core";
import {
  exampleDeployment,
  runVaultContract,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { create, localVault } from "./index.js";

runVaultContract("vault-local", async () => ({
  vault: await create({ ephemeral: true }),
  other: await create({ ephemeral: true }),
  requests: () => 0,
}));

const master = bytesToBase64(new Uint8Array(32).fill(9));

describe("vault-local", () => {
  it("derives the same keys from the same master secret, read through the secret source", async () => {
    const reads: string[] = [];
    const secretSource = {
      read: async (id: string) => {
        reads.push(id);
        return `${master}\n`;
      },
    };
    const a = await create({ secretId: "vault-key" }, { secretSource });
    const b = await create({}, { key: master });
    expect(reads).toEqual(["vault-key"]);
    const context = { jobId: "job-1", purpose: "credentials", slot: "prod" };
    const sealed = await a.encrypt(new TextEncoder().encode("x"), context);
    expect(new TextDecoder().decode(await b.decrypt(sealed, context))).toBe(
      "x",
    );
    const digest = new Uint8Array(32);
    expect(await a.fingerprintKey.mac(digest)).toEqual(
      await b.fingerprintKey.mac(digest),
    );
  });

  it("refuses an ambiguous or short key", async () => {
    await expect(create({})).rejects.toThrow(/exactly one/);
    await expect(create({ ephemeral: true }, { key: master })).rejects.toThrow(
      /exactly one/,
    );
    await expect(
      create({}, { key: bytesToBase64(new Uint8Array(16)) }),
    ).rejects.toThrow(/32 bytes/);
    await expect(create({}, { key: "not base64!" })).rejects.toThrow(/base64/);
  });

  it("refuses a ciphertext of another format as invalid", async () => {
    const vault = await create({ ephemeral: true });
    const error = await vault
      .decrypt("AQID", { jobId: "j", purpose: "credentials" })
      .catch((e) => e);
    expect(error).toBeInstanceOf(VaultError);
    expect(error.code).toBe("invalid");
  });

  it("is refused by a function platform", () => {
    const deployment = exampleDeployment();
    deployment.vault = localVault({ secret: env("VAULT_KEY") });
    expect(validateDeployment(deployment)).toEqual(
      expect.arrayContaining([
        {
          path: "vault.manifest.requires",
          message: "Platform does not provide long-lived-process",
        },
      ]),
    );
  });

  it("validates on a platform that provides them, with the key bound to the vault's roles", () => {
    const deployment = exampleDeployment();
    deployment.platform = {
      ...deployment.platform,
      manifest: {
        ...deployment.platform.manifest,
        provides: [
          ...deployment.platform.manifest.provides,
          "long-lived-process",
        ],
        compute: "long-lived",
      },
    };
    deployment.variables = { VAULT_KEY: { type: "string", sensitive: false } };
    deployment.vault = localVault({ secret: variable("VAULT_KEY") });
    expect(validateDeployment(deployment)).toEqual([]);
    const grants = deriveAccess(deployment).grants.filter(
      (g) => g.selection === "vault",
    );
    expect(grants.map((g) => `${g.functionId}:${g.capability}`).sort()).toEqual(
      ["api:encrypt", "shared:decrypt", "shared:encrypt", "shared:mac"],
    );
  });
});
