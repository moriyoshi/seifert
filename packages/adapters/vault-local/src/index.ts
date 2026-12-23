import {
  base64ToBytes,
  type SecretSource,
  type Vault,
} from "@moriyoshi/seifert-core";
import { z } from "zod";
import { LocalVault } from "./vault.js";

export const configSchema = z.union([
  z.strictObject({
    /** The `SecretSource` identifier of the master key (base64 of at least 32 bytes). */
    secretId: z.string().min(1),
  }),
  z.strictObject({
    /**
     * A fresh random key for this process only: ciphertexts and fingerprints do not survive a
     * restart, and no other process can open them. For tests; a deployment names a secret.
     */
    ephemeral: z.literal(true),
  }),
  z.strictObject({}),
]);
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  secretSource?: Pick<SecretSource, "read">;
  /** The master key's base64 text, handed in directly (a value-delivered binding). Never logged. */
  key?: string;
}

export {
  infra,
  localVault,
  manifest,
  VAULT_KEY_BINDING,
} from "./deployment.js";
export { LocalVault } from "./vault.js";

/** The standalone `Vault`: one master key from a secret, a value binding, or (tests) at random. */
export async function create(
  config: Config,
  bindings: Bindings = {},
): Promise<Vault> {
  const parsed = configSchema.parse(config);
  const sources = [
    "secretId" in parsed,
    "ephemeral" in parsed,
    bindings.key !== undefined,
  ].filter(Boolean).length;
  if (sources !== 1)
    throw new Error(
      "vault-local takes exactly one of config.secretId, config.ephemeral or bindings.key",
    );
  if ("ephemeral" in parsed)
    return LocalVault.fromMaster(crypto.getRandomValues(new Uint8Array(32)));
  let text = bindings.key;
  if ("secretId" in parsed) {
    if (!bindings.secretSource)
      throw new Error("vault-local needs a secret source for secretId");
    text = await bindings.secretSource.read(parsed.secretId);
  }
  let master: Uint8Array;
  try {
    master = base64ToBytes((text ?? "").trim());
  } catch {
    throw new Error("The vault key is not base64");
  }
  return LocalVault.fromMaster(master);
}
