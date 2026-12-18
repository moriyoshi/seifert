// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/adapters/signer-aws-kms/src/stack.ts (as deployment.ts)
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import {
  type AdapterSelection,
  deploymentValue,
  env,
  type InfraDescriptor,
  out,
  type TokenSignerManifest,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** The environment binding that carries the key's ARN from the module output to the signing role. */
export const SIGNER_KEY_BINDING = "SEIFERT_SIGNER_KEY_ID";

/**
 * Selection settings. The key itself is provisioned by the module and reaches the signing role as a
 * binding, so there is no `keyId` here (the `create(config, bindings)` form takes one).
 */
export const selectionConfigSchema = z.strictObject({
  region: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .optional(),
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
  /** Days KMS waits before deleting a key scheduled for deletion (7 to 30). */
  deletionWindowDays: z.number().int().min(7).max(30).optional(),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: TokenSignerManifest<SelectionConfig> = {
  id: "signer-aws-kms",
  kind: "signer",
  configSchema: selectionConfigSchema,
  capabilities: {},
  runtimes: ["node"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/kms-signing-key`): one `ECC_NIST_P256` signing key whose
 * private half never leaves KMS. The `sign` policy is `kms:Sign` and `kms:GetPublicKey` on that one
 * key and goes only to the roles whose requirement rows name the `signer` kind; `public_jwks` is
 * the key set a verifier trusts, computed in Terraform from the key's public half.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "kms-signing-key",
    outputs: {
      key_arn: "string",
      public_key: "string",
      public_jwks: "json",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => ({
    name: deploymentValue("name"),
    tags: deploymentValue("tags"),
    ...(config.deletionWindowDays === undefined
      ? {}
      : { deletion_window_in_days: config.deletionWindowDays }),
  }),
  resources: { primary: out("key_arn") },
  capabilities: { sign: { primary: out("policies", "sign", "primary") } },
  bindings: [
    {
      name: SIGNER_KEY_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("key_arn"),
    },
  ],
};

/** The signer selection of an AWS deployment: a KMS key created by the deployment. */
export function awsKmsSigner(
  config: SelectionConfig = {},
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/seifert-signer-aws-kms/runtime",
  };
}

/** Settings of a key that already exists: nothing is provisioned, so no module input is configurable. */
export const existingConfigSchema = z.strictObject({
  region: selectionConfigSchema.shape.region,
  endpoint: selectionConfigSchema.shape.endpoint,
  requestTimeoutMs: selectionConfigSchema.shape.requestTimeoutMs,
  overallTimeoutMs: selectionConfigSchema.shape.overallTimeoutMs,
});
export type ExistingConfig = z.input<typeof existingConfigSchema>;

/**
 * No Terraform module: the key (`ECC_NIST_P256`, `SIGN_VERIFY`) exists already and the operator
 * grants `kms:Sign` and `kms:GetPublicKey` on it to the signing role's identity (an ECS task role)
 * outside this deployment. The deployment cannot derive that grant, and the verifiers' `jwks` is
 * the operator's to supply.
 */
export const existingInfra: InfraDescriptor<ExistingConfig> = {
  module: {
    provider: "local",
    component: "signer-aws-kms-existing",
    outputs: {},
  },
  inputs: () => ({}),
  resources: { primary: "external" },
  capabilities: { sign: { primary: null } },
  bindings: [],
};

/**
 * The signer selection of a deployment that uses a key managed outside its Terraform: an existing
 * KMS key, signed with the host's own credentials (static keys, the ECS container credential
 * endpoint or a web identity token, through `./runtime-node`). The key's ARN is not in the
 * deployment (it is an account id): it is the value `SEIFERT_SIGNER_KEY_ID` the operator delivers
 * to the signing role only. It is declared as a secret binding because that is how a platform
 * whose grants are not IAM policy documents expresses "only this role holds it"; the value itself
 * is not sensitive. The platform does not promise cloud credentials, so a host without them fails
 * at start-up.
 */
export function existingAwsKmsSigner(
  config: ExistingConfig = {},
): AdapterSelection<ExistingConfig> {
  return {
    manifest: {
      ...manifest,
      configSchema: existingConfigSchema,
      requires: [],
      adapterAuthorization: "secret-binding",
      capabilities: {
        authorizationScope:
          "One KMS key id, delivered to the signing role only; the grant on the key is the operator's.",
      },
    },
    infra: {
      ...existingInfra,
      bindings: [
        {
          name: SIGNER_KEY_BINDING,
          kind: "secret",
          purpose: "primary",
          value: env(SIGNER_KEY_BINDING),
          secretDelivery: "value",
        },
      ],
    },
    config: existingConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-signer-aws-kms/runtime-node",
    existing: {},
  };
}
