import type { AwsCredentials } from "@moriyoshi/seifert-aws-signing";
import type { BlobStore, Logger } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { S3BlobStore } from "./blob.js";
import { selectionConfigSchema } from "./deployment.js";

export const configSchema = selectionConfigSchema
  .omit({ noncurrentVersionRetentionDays: true })
  .extend({
    /** The bucket (`SEIFERT_BLOB_BUCKET`). */
    bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  });
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** Defaults to the `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` of `environment`. */
  credentials?: () => AwsCredentials | Promise<AwsCredentials>;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  logger?: Logger;
}

export { S3BlobStore } from "./blob.js";
export { BLOB_BUCKET_BINDING, infra, manifest, s3Blob } from "./deployment.js";

/** The S3 `BlobStore`: signed requests, no AWS SDK (the runner and, since S10, the dashboard build it from `SEIFERT_BLOB_BUCKET`; the dashboard reads plan JSON and logs through it). */
export function create(config: Config, bindings: Bindings = {}): BlobStore {
  const parsed = configSchema.parse(config);
  const env = bindings.environment ?? {};
  const region = parsed.region ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  if (!region)
    throw new Error("blob-s3 needs a region (config.region or AWS_REGION)");
  return new S3BlobStore({
    bucket: parsed.bucket,
    region,
    ...(parsed.endpoint ? { endpoint: parsed.endpoint } : {}),
    ...(parsed.forcePathStyle ? { forcePathStyle: true } : {}),
    credentials:
      bindings.credentials ??
      (() => ({
        accessKeyId: env.AWS_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? "",
        sessionToken: env.AWS_SESSION_TOKEN,
      })),
    maxObjectBytes: parsed.maxObjectBytes ?? 256 * 1024 * 1024,
    requestTimeoutMs: parsed.requestTimeoutMs ?? 10_000,
    transferTimeoutMs: parsed.transferTimeoutMs ?? 300_000,
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.logger ? { logger: bindings.logger } : {}),
  });
}
