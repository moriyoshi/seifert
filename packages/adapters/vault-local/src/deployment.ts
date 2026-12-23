import {
  type AdapterManifest,
  type AdapterSelection,
  type Binding,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  isVariableRef,
  type VariableRef,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** The secret binding that carries the master key (or its secret's identifier). */
export const VAULT_KEY_BINDING = "SEIFERT_VAULT_KEY";

export const selectionConfigSchema = z.strictObject({
  secretDelivery: z.enum(["identifier", "value"]).default("identifier"),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

/**
 * The standalone platform's vault. Every role that holds a vault row reads the same master key,
 * so the separation `vault-kms` enforces (the API encrypts but cannot decrypt; the runner
 * decrypts only its own job's secrets) does not exist here: the process boundary is the only
 * one. Its `requires` keep it to a long-lived platform (the standalone server); a function
 * platform (AWS) refuses it at validation.
 */
export const manifest: AdapterManifest<SelectionConfig> = {
  id: "vault-local",
  kind: "vault",
  configSchema: selectionConfigSchema,
  capabilities: { fingerprintKey: "hmac-sha256-local" },
  runtimes: ["node"],
  requires: ["long-lived-process"],
  adapterAuthorization: "secret-binding",
};

/** No Terraform module: the key is an operator-supplied secret. */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: { provider: "local", component: "vault-local", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "external" },
  capabilities: {
    encrypt: { primary: null },
    decrypt: { primary: null },
    mac: { primary: null },
  },
  bindings: [],
};

/**
 * The vault selection of a standalone deployment. `secret` names the master key: a variable (the
 * identifier of a secret the platform's secret source reads) or a runtime environment reference
 * (a value delivered outside Terraform). The value is base64 of at least 32 random bytes.
 */
export function localVault(options: {
  secret: VariableRef | EnvRef;
}): AdapterSelection<SelectionConfig> {
  const { secret } = options;
  if (
    !isVariableRef(secret) &&
    !(isEnvRef(secret) && secret.phase === "runtime")
  )
    throw new Error(
      "The vault key must be a variable or a runtime env reference",
    );
  const delivery = isEnvRef(secret) ? "value" : "identifier";
  const binding: Binding = {
    name: VAULT_KEY_BINDING,
    kind: "secret",
    purpose: "primary",
    value: secret,
    ...(delivery === "value" ? { secretDelivery: "value" as const } : {}),
  };
  return {
    manifest,
    infra: { ...infra, bindings: [binding] },
    runtimeModule: "@moriyoshi/seifert-vault-local",
    config: { secretDelivery: delivery },
    existing: {},
  };
}
