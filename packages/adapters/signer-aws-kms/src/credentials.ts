// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/adapters/signer-aws-kms/src/credentials.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import {
  type CredentialSources,
  credentialProvider as sharedCredentialProvider,
} from "@moriyoshi/seifert-aws-signing";

export {
  CREDENTIAL_REFRESH_MARGIN_SEC,
  type CredentialSources,
} from "@moriyoshi/seifert-aws-signing";

/**
 * The credential chain of a host without static keys (the ECS container credential endpoint, a
 * web identity token), from `@moriyoshi/seifert-aws-signing`; only the STS session name differs.
 */
export function credentialProvider(
  sources: CredentialSources,
  region: string,
): ReturnType<typeof sharedCredentialProvider> {
  return sharedCredentialProvider(
    { roleSessionName: "seifert-signer", ...sources },
    region,
  );
}
