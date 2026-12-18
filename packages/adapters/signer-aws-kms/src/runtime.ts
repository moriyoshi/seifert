// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/adapters/signer-aws-kms/src/runtime.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import type {
  CreateContext,
  PublicKeyTokenSigner,
} from "@moriyoshi/seifert-core";
import { type SelectionConfig, SIGNER_KEY_BINDING } from "./deployment.js";
import { create as createSigner } from "./index.js";

/**
 * The deployed form: the key ARN arrives as the `SEIFERT_SIGNER_KEY_ID` binding of the signing
 * role (the module output), the credentials from the function's environment.
 */
export async function create({
  config,
  bindings,
  environment = {},
}: CreateContext<
  SelectionConfig,
  Record<string, unknown>
>): Promise<PublicKeyTokenSigner> {
  const keyId = bindings[SIGNER_KEY_BINDING];
  if (typeof keyId !== "string" || !keyId)
    throw new Error("Missing the signing key binding");
  return createSigner(
    {
      keyId,
      ...(config.region === undefined ? {} : { region: config.region }),
      ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
      ...(config.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: config.requestTimeoutMs }),
      ...(config.overallTimeoutMs === undefined
        ? {}
        : { overallTimeoutMs: config.overallTimeoutMs }),
    },
    { environment },
  );
}
