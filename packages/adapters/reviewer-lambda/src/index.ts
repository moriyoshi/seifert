import type { AwsCredentials } from "@moriyoshi/seifert-aws-signing";
import type { RequestAuth, Reviewer } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { FUNCTION_ARN } from "./deployment.js";
import { LambdaReviewer } from "./reviewer.js";

export {
  DEFAULT_BUNDLE_BYTES,
  FUNCTION_ARN,
  infra,
  lambdaReviewer,
  MAX_BUNDLE_BYTES,
  MAX_EVENT_BYTES,
  manifest,
  REVIEWER_ID,
  selectionConfigSchema,
} from "./deployment.js";
export { LambdaReviewer } from "./reviewer.js";

/** The runtime config: the function, and optionally an endpoint origin. */
export const configSchema = z.strictObject({
  functionArn: z.string().regex(FUNCTION_ARN, "must be a Lambda function ARN"),
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** The deployment's signer (`auth: signature`) or the shared key (`auth: hmac`). */
  auth: RequestAuth;
  /** Defaults to the `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` of `environment`. */
  credentials?: () => AwsCredentials | Promise<AwsCredentials>;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** The Lambda `Reviewer`: a signed asynchronous `Invoke`, no AWS SDK. */
export function create(config: Config, bindings: Bindings): Reviewer {
  const parsed = configSchema.parse(config);
  const region = FUNCTION_ARN.exec(parsed.functionArn)?.[1] as string;
  const env = bindings.environment ?? {};
  return new LambdaReviewer({
    region,
    endpoint: (
      parsed.endpoint ?? `https://lambda.${region}.amazonaws.com`
    ).replace(/\/+$/, ""),
    functionArn: parsed.functionArn,
    auth: bindings.auth,
    ...(parsed.requestTimeoutMs
      ? { requestTimeoutMs: parsed.requestTimeoutMs }
      : {}),
    credentials:
      bindings.credentials ??
      (() => ({
        accessKeyId: env.AWS_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? "",
        ...(env.AWS_SESSION_TOKEN
          ? { sessionToken: env.AWS_SESSION_TOKEN }
          : {}),
      })),
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.sleep ? { sleep: bindings.sleep } : {}),
    ...(bindings.random ? { random: bindings.random } : {}),
  });
}
