import type { AwsCredentials } from "@moriyoshi/seifert-aws-signing";
import type { Logger, Source } from "@moriyoshi/seifert-core";
import type { z } from "zod";
import { selectionConfigSchema } from "./deployment.js";
import { S3Source } from "./source.js";

export const configSchema = selectionConfigSchema;
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** Defaults to the `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` of `environment`. */
  credentials?: () => AwsCredentials | Promise<AwsCredentials>;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  logger?: Logger;
}

export { infra, manifest, s3Source } from "./deployment.js";
export { S3Source } from "./source.js";

/** The versioned S3 `Source`: signed requests, no AWS SDK. */
export function create(config: Config, bindings: Bindings = {}): Source {
  const parsed = configSchema.parse(config);
  const env = bindings.environment ?? {};
  const region = parsed.region ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  if (!region)
    throw new Error("source-s3 needs a region (config.region or AWS_REGION)");
  return new S3Source({
    region,
    ...(parsed.endpoint ? { endpoint: parsed.endpoint } : {}),
    ...(parsed.forcePathStyle ? { forcePathStyle: true } : {}),
    locations: parsed.locations,
    credentials:
      bindings.credentials ??
      (() => ({
        accessKeyId: env.AWS_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? "",
        sessionToken: env.AWS_SESSION_TOKEN,
      })),
    maxArchiveBytes: parsed.maxArchiveBytes ?? 256 * 1024 * 1024,
    requestTimeoutMs: parsed.requestTimeoutMs ?? 10_000,
    archiveTimeoutMs: parsed.archiveTimeoutMs ?? 300_000,
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.logger ? { logger: bindings.logger } : {}),
  });
}
