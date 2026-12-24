import type { AwsCredentials } from "@moriyoshi/seifert-aws-signing";
import type { AuditArchive, Logger } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { S3AuditArchive } from "./archive.js";
import { selectionConfigSchema } from "./deployment.js";

export const configSchema = selectionConfigSchema
  .pick({
    region: true,
    endpoint: true,
    forcePathStyle: true,
    requestTimeoutMs: true,
  })
  .extend({
    /** The archive bucket (`SEIFERT_AUDIT_BUCKET`). */
    bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  });
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  credentials?: () => AwsCredentials | Promise<AwsCredentials>;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  logger?: Logger;
}

export { S3AuditArchive } from "./archive.js";
export {
  AUDIT_BUCKET_BINDING,
  auditS3,
  infra,
  manifest,
} from "./deployment.js";

/** The S3 Object Lock `AuditArchive`: signed requests over fetch, no AWS SDK. */
export function create(config: Config, bindings: Bindings = {}): AuditArchive {
  const parsed = configSchema.parse(config);
  const env = bindings.environment ?? {};
  const region = parsed.region ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  if (!region)
    throw new Error("audit-s3 needs a region (config.region or AWS_REGION)");
  return new S3AuditArchive({
    bucket: parsed.bucket,
    region,
    ...(parsed.endpoint ? { endpoint: parsed.endpoint } : {}),
    ...(parsed.forcePathStyle ? { forcePathStyle: true } : {}),
    ...(parsed.requestTimeoutMs
      ? { requestTimeoutMs: parsed.requestTimeoutMs }
      : {}),
    credentials:
      bindings.credentials ??
      (() => ({
        accessKeyId: env.AWS_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? "",
        sessionToken: env.AWS_SESSION_TOKEN,
      })),
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.logger ? { logger: bindings.logger } : {}),
  });
}
