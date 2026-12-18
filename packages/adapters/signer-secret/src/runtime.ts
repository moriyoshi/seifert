// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/adapters/signer-secret/src/runtime.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import type {
  CreateContext,
  PublicKeyTokenSigner,
} from "@moriyoshi/seifert-core";
import { SIGNER_SECRET_BINDING, selectionConfigSchema } from "./deployment.js";
import { create as createSigner } from "./index.js";

/**
 * The deployed form. The binding holds the key text itself (`secretDelivery: "value"`, delivered
 * outside Terraform) or the identifier of the secret that does, read once through the platform's
 * secret source.
 */
export async function create(
  context: CreateContext<unknown, Record<string, unknown>>,
): Promise<PublicKeyTokenSigner> {
  const config = selectionConfigSchema.parse(context.config);
  const bound = context.bindings[SIGNER_SECRET_BINDING];
  if (typeof bound !== "string" || !bound)
    throw new Error("Missing the signing key binding");
  if (config.secretDelivery === "value")
    return createSigner({}, { jwk: bound });
  if (!context.secretSource)
    throw new Error("The signer needs a secret source");
  return createSigner(
    { secretId: bound },
    { secretSource: context.secretSource },
  );
}
