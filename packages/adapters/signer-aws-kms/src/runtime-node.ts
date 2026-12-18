// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/adapters/signer-aws-kms/src/runtime-node.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import { readFile } from "node:fs/promises";
import type {
  CreateContext,
  PublicKeyTokenSigner,
} from "@moriyoshi/seifert-core";
import { credentialProvider } from "./credentials.js";
import { type SelectionConfig, SIGNER_KEY_BINDING } from "./deployment.js";
import { create as createSigner } from "./index.js";

/**
 * The deployed form on a Node host that gives the process cloud credentials without static keys
 * (an ECS task through the container credential endpoint, or a web identity token). The key id
 * arrives as the `SEIFERT_SIGNER_KEY_ID` binding; the credentials come from static keys when set,
 * else the container credential agent, else a web identity token (see `credentialProvider`).
 * Function platforms keep `./runtime`, which imports nothing from `node:*`.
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
  const arnRegion = /^arn:aws[a-z-]*:kms:([a-z0-9-]+):/.exec(keyId)?.[1];
  const region =
    arnRegion ??
    config.region ??
    environment.AWS_REGION ??
    environment.AWS_DEFAULT_REGION;
  if (!region) throw new Error("signer-aws-kms needs a key ARN or a region");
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
    {
      environment,
      credentials: credentialProvider(
        { environment, readFile: (path) => readFile(path, "utf8") },
        region,
      ),
    },
  );
}
