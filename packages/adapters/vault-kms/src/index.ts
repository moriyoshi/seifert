import type { AwsCredentials } from "@moriyoshi/seifert-aws-signing";
import type { Logger, Vault } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { KmsVault } from "./vault.js";

const KEY_ARN =
  /^arn:aws(?:-cn|-us-gov)?:kms:([a-z0-9-]+):[0-9]{12}:(?:key\/[0-9a-zA-Z-]{1,128}|alias\/[a-zA-Z0-9/_-]{1,256})$/;
const keyId = z.string().regex(KEY_ARN, "must be a KMS key or alias ARN");

export const configSchema = z
  .strictObject({
    /** The symmetric key's ARN (`SEIFERT_VAULT_KEY_ID`); absent in a role that only MACs. */
    keyId: keyId.optional(),
    /** The HMAC key's ARN (`SEIFERT_VAULT_MAC_KEY_ID`); only the runner holds it. */
    macKeyId: keyId.optional(),
    endpoint: z.url().optional(),
    requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
    overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
  })
  .refine((c) => c.keyId || c.macKeyId, {
    message: "vault-kms needs keyId, macKeyId or both",
  })
  .refine(
    (c) =>
      !c.keyId ||
      !c.macKeyId ||
      KEY_ARN.exec(c.keyId)?.[1] === KEY_ARN.exec(c.macKeyId)?.[1],
    { message: "both keys must be in one region", path: ["macKeyId"] },
  );
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** Defaults to the `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` of `environment`. */
  credentials?: () => AwsCredentials | Promise<AwsCredentials>;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Logger;
}

export {
  infra,
  kmsVault,
  manifest,
  VAULT_KEY_BINDING,
  VAULT_MAC_KEY_BINDING,
} from "./deployment.js";
export { KmsVault } from "./vault.js";

/** The KMS `Vault`: signed JSON requests, no AWS SDK; the region comes from the key ARNs. */
export function create(config: Config, bindings: Bindings = {}): Vault {
  const parsed = configSchema.parse(config);
  const region = KEY_ARN.exec(
    parsed.keyId ?? parsed.macKeyId ?? "",
  )?.[1] as string;
  const env = bindings.environment ?? {};
  return new KmsVault({
    region,
    endpoint: (
      parsed.endpoint ?? `https://kms.${region}.amazonaws.com`
    ).replace(/\/+$/, ""),
    ...(parsed.keyId ? { keyId: parsed.keyId } : {}),
    ...(parsed.macKeyId ? { macKeyId: parsed.macKeyId } : {}),
    credentials:
      bindings.credentials ??
      (() => ({
        accessKeyId: env.AWS_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? "",
        sessionToken: env.AWS_SESSION_TOKEN,
      })),
    ...(parsed.requestTimeoutMs
      ? { requestTimeoutMs: parsed.requestTimeoutMs }
      : {}),
    ...(parsed.overallTimeoutMs
      ? { overallTimeoutMs: parsed.overallTimeoutMs }
      : {}),
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.sleep ? { sleep: bindings.sleep } : {}),
    ...(bindings.random ? { random: bindings.random } : {}),
    ...(bindings.logger ? { logger: bindings.logger } : {}),
  });
}
