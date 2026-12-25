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

/**
 * The runtime config: the function by ARN, or by name in the caller's region (a hosted reference
 * reviewer, S11b, which the deployment creates in its own account and region), and optionally an
 * endpoint origin.
 */
export const configSchema = z
  .strictObject({
    functionArn: z
      .string()
      .regex(FUNCTION_ARN, "must be a Lambda function ARN")
      .optional(),
    functionName: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/, "must be a Lambda function name")
      .optional(),
    endpoint: z.url().optional(),
    requestTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
  })
  .refine(
    (value) =>
      (value.functionArn === undefined) !== (value.functionName === undefined),
    { message: "give functionArn or functionName" },
  );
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
  const env = bindings.environment ?? {};
  const region = parsed.functionArn
    ? (FUNCTION_ARN.exec(parsed.functionArn)?.[1] as string)
    : (env.AWS_REGION ?? env.AWS_DEFAULT_REGION);
  if (!region)
    throw new Error("reviewer-lambda: a function by name needs AWS_REGION");
  return new LambdaReviewer({
    region,
    endpoint: (
      parsed.endpoint ?? `https://lambda.${region}.amazonaws.com`
    ).replace(/\/+$/, ""),
    functionArn: (parsed.functionArn ?? parsed.functionName) as string,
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
