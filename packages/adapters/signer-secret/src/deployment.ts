// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/adapters/signer-secret/src/stack.ts (as deployment.ts)
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import {
  type AdapterSelection,
  type Binding,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  isVariableRef,
  type TokenSignerManifest,
  type VariableRef,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** The secret binding that carries the signing key (or the identifier of its secret) to the signing role. */
export const SIGNER_SECRET_BINDING = "SEIFERT_SIGNER_JWK";

/** Selection settings: how the binding is delivered (the selection factory sets it). */
export const selectionConfigSchema = z.strictObject({
  secretDelivery: z.enum(["identifier", "value"]).default("identifier"),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: TokenSignerManifest<SelectionConfig> = {
  id: "signer-secret",
  kind: "signer",
  configSchema: selectionConfigSchema,
  capabilities: {},
  runtimes: ["node"],
  requires: [],
};

/**
 * No Terraform module: the key is an operator-supplied secret (a Secrets Manager secret), so the
 * selection carries `existing: {}`, and the one secret binding is delivered only to the roles whose
 * requirement rows name the `signer` kind (none yet; TODO(Later): the token issuer). This is the
 * weakest custody: the signing process can read the key, and a leak is permanent until the key is
 * rotated.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: { provider: "local", component: "signer-secret", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "external" },
  capabilities: { sign: { primary: null } },
  bindings: [],
};

/**
 * The signer selection of a deployment that keeps the key as a secret. `secret` is a variable
 * reference (the identifier of a secret the platform's secret source reads, granted to the signing
 * role only) or a runtime environment reference (a platform that delivers values set outside
 * Terraform).
 */
export function secretSigner(options: {
  secret: VariableRef | EnvRef;
}): AdapterSelection<SelectionConfig> {
  const { secret } = options;
  if (
    !isVariableRef(secret) &&
    !(isEnvRef(secret) && secret.phase === "runtime")
  )
    throw new Error(
      "The signer secret must be a variable or a runtime env reference",
    );
  const delivery = isEnvRef(secret) ? "value" : "identifier";
  const binding: Binding = {
    name: SIGNER_SECRET_BINDING,
    kind: "secret",
    purpose: "primary",
    value: secret,
    ...(delivery === "value" ? { secretDelivery: "value" as const } : {}),
  };
  return {
    manifest: {
      ...manifest,
      adapterAuthorization: "secret-binding",
      capabilities: {
        authorizationScope:
          "One secret holding the signing key; delivered to the signing role only.",
      },
    },
    infra: { ...infra, bindings: [binding] },
    runtimeModule: "@moriyoshi/seifert-signer-secret/runtime",
    config: { secretDelivery: delivery },
    existing: {},
  };
}
