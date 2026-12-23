import type { AwsCredentials } from "@moriyoshi/seifert-aws-signing";
import type { Clock, Logger, Store } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { DynamoClient } from "./client.js";
import { STORE_TABLE_BINDING } from "./deployment.js";
import { DynamoStore } from "./store.js";

export const configSchema = z.strictObject({
  /** The table name; by default the `SEIFERT_STORE_TABLE` binding of `environment`. */
  table: z.string().min(3).max(255).optional(),
  region: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .optional(),
  /** Emulator or VPC endpoint override. */
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** Defaults to the `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` of `environment`. */
  credentials?: () => AwsCredentials | Promise<AwsCredentials>;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: Logger;
}

export { dynamoStore, infra, manifest } from "./deployment.js";
export {
  DynamoStoreAccessDeniedError,
  DynamoStoreError,
  DynamoStoreThrottledError,
  DynamoStoreUnavailableError,
} from "./errors.js";

/** The AWS platform's `Store`: one DynamoDB table, signed requests, no AWS SDK. */
export function create(config: Config, bindings: Bindings = {}): Store {
  const parsed = configSchema.parse(config);
  const env = bindings.environment ?? {};
  const table = parsed.table ?? env[STORE_TABLE_BINDING];
  const region = parsed.region ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  if (!table)
    throw new Error(
      `store-dynamodb needs a table (config.table or ${STORE_TABLE_BINDING})`,
    );
  if (!region)
    throw new Error(
      "store-dynamodb needs a region (config.region or AWS_REGION)",
    );
  const client = new DynamoClient({
    table,
    region,
    ...(parsed.endpoint ? { endpoint: parsed.endpoint } : {}),
    credentials:
      bindings.credentials ??
      (() => ({
        accessKeyId: env.AWS_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? "",
        sessionToken: env.AWS_SESSION_TOKEN,
      })),
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.logger ? { logger: bindings.logger } : {}),
    ...(parsed.requestTimeoutMs
      ? { requestTimeoutMs: parsed.requestTimeoutMs }
      : {}),
    ...(parsed.overallTimeoutMs
      ? { overallTimeoutMs: parsed.overallTimeoutMs }
      : {}),
  });
  return new DynamoStore({
    client,
    ...(bindings.clock ? { clock: bindings.clock } : {}),
  });
}
