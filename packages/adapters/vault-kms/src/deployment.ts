import {
  type AdapterManifest,
  type AdapterSelection,
  deploymentValue,
  type InfraDescriptor,
  out,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** The environment bindings that carry the two key ARNs from the module to the roles. */
export const VAULT_KEY_BINDING = "SEIFERT_VAULT_KEY_ID";
export const VAULT_MAC_KEY_BINDING = "SEIFERT_VAULT_MAC_KEY_ID";

export const selectionConfigSchema = z.strictObject({
  region: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .optional(),
  /** Emulator or VPC endpoint override: an origin. */
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
  /** Days KMS waits before deleting a key scheduled for deletion (7 to 30). */
  deletionWindowDays: z.number().int().min(7).max(30).optional(),
  /**
   * The runner roles the key policies allow to decrypt and MAC (and deny every other role), by
   * name suffix: `<deployment>-<suffix>`. `executor-ecs`'s job role is `runner-job`, the default.
   */
  runnerRoleSuffixes: z
    .array(z.string().regex(/^[A-Za-z0-9+=,.@_-]{1,20}$/))
    .default(["runner-job"]),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: "vault-kms",
  kind: "vault",
  configSchema: selectionConfigSchema,
  capabilities: { fingerprintKey: "kms-hmac-256" },
  runtimes: ["node"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/kms-vault`): a symmetric `ENCRYPT_DECRYPT` key (rotated
 * yearly) and an `HMAC_256` `GENERATE_VERIFY_MAC` key. Policies:
 *
 * - `encrypt` (api, dashboard, steps): `kms:Encrypt` on the symmetric key, only with a `jobId` in
 *   the context and no context key outside `VAULT_CONTEXT_KEYS`;
 * - `decrypt` (runner): `kms:Decrypt` on it only when `kms:EncryptionContext:jobId` equals the
 *   session's `seifert:job` tag, or (lent credentials, S8: `purpose` `credentials`, encrypted under
 *   the plan job's ID) `kms:EncryptionContext:planId` equals its `seifert:plan` tag. The key policy
 *   denies every other decrypt as well, so an identity policy granted elsewhere cannot widen it
 *   (the API can never decrypt);
 * - `mac` (runner): `kms:GenerateMac` on the HMAC key with `HMAC_SHA_256` only.
 *
 * The roles get the key ARNs as `SEIFERT_VAULT_KEY_ID` (encrypt and decrypt) and
 * `SEIFERT_VAULT_MAC_KEY_ID` (mac); the runner reads them as settings (S6b), and the platforms
 * build `create`'s config from them for api and steps. The key policies name the runner's job role
 * (`runnerRoleSuffixes`, `<deployment>-runner-job`), not its ARN: the job role holds this module's
 * policies, so an ARN input would make the two modules depend on each other.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "kms-vault",
    outputs: {
      key_arn: "string",
      mac_key_arn: "string",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => ({
    name: deploymentValue("name"),
    tags: deploymentValue("tags"),
    protection: deploymentValue("protection"),
    ...(config.deletionWindowDays === undefined
      ? {}
      : { deletion_window_in_days: config.deletionWindowDays }),
    runner_role_suffixes: [
      ...(selectionConfigSchema.parse(config).runnerRoleSuffixes ?? []),
    ],
  }),
  resources: { primary: out("key_arn") },
  capabilities: {
    encrypt: { primary: out("policies", "encrypt", "primary") },
    decrypt: { primary: out("policies", "decrypt", "primary") },
    mac: { primary: out("policies", "mac", "primary") },
  },
  bindings: [
    {
      name: VAULT_KEY_BINDING,
      kind: "env",
      purpose: "primary",
      capabilities: ["encrypt", "decrypt"],
      value: out("key_arn"),
    },
    {
      name: VAULT_MAC_KEY_BINDING,
      kind: "env",
      purpose: "primary",
      capabilities: ["mac"],
      value: out("mac_key_arn"),
    },
  ],
};

/** The vault selection of an AWS deployment: two KMS keys created by the deployment. */
export function kmsVault(
  config: SelectionConfig = {},
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config: selectionConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-vault-kms",
  };
}
