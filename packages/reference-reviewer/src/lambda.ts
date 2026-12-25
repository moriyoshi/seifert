import {
  REFERENCE_ENV,
  type ReferenceReviewerConfig,
  referenceReviewerSchema,
  type SeifertPublicJwk,
} from "@moriyoshi/seifert-core";
import { anthropicBackend } from "./anthropic.js";
import {
  type AwsAccess,
  hmacKeyOf,
  jwkVerdictKey,
  kmsVerdictKey,
  secretString,
} from "./keys.js";
import { ReferenceReviewer, type ReviewLog } from "./review.js";

/**
 * The reference reviewer as an AWS Lambda function: the target of `reviewer-lambda`, invoked
 * asynchronously (`InvocationType: Event`) with Seifert's request as the event. The handler runs
 * the whole review before it returns (Lambda keeps the invocation alive until then), bounded by
 * the request's deadline and the function's remaining time; it never throws, so Lambda never
 * retries an event (the module also sets `maximum_retry_attempts = 0`).
 *
 * Configuration comes from the environment the platform's module sets (`REFERENCE_ENV`), read once
 * per cold start together with the API key (Secrets Manager) and the verdict key (KMS). The
 * test-only `claude-cli` backend is refused here and its module is never imported.
 */

/** Kept back from the function's remaining time, so the verdict is delivered before Lambda stops it. */
const FUNCTION_RESERVE_MS = 5_000;

export interface LambdaContext {
  getRemainingTimeInMillis(): number;
}

type Environment = Readonly<Record<string, string | undefined>>;

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
function baseUrlOf(text: string | undefined): string | undefined {
  if (text === undefined || text === "") return undefined;
  const url = new URL(text);
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOOPBACK.has(url.hostname))
  )
    throw new Error(
      `${REFERENCE_ENV.modelBaseUrl} must be https (plain http only to loopback)`,
    );
  return text.replace(/\/+$/, "");
}

const required = (environment: Environment, name: string): string => {
  const value = environment[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

/** Build the reviewer from the function's environment (exported for tests). */
export async function reviewerFromEnvironment(
  environment: Environment,
  options: { fetch?: typeof fetch; log?: ReviewLog } = {},
): Promise<ReferenceReviewer> {
  const name = required(environment, REFERENCE_ENV.name);
  let reference: ReferenceReviewerConfig;
  try {
    reference = referenceReviewerSchema.parse(
      JSON.parse(required(environment, REFERENCE_ENV.reference)),
    );
  } catch (error) {
    throw new Error(
      `${REFERENCE_ENV.reference} is not a reference block: ${(error as Error).message.slice(0, 200)}`,
    );
  }
  if (reference.backend === "claude-cli")
    throw new Error(
      "backend claude-cli is test-only: the Lambda handler never runs it",
    );
  const region = environment.AWS_REGION ?? environment.AWS_DEFAULT_REGION;
  if (!region) throw new Error("AWS_REGION is not set");
  const aws: AwsAccess = {
    region,
    credentials: () => ({
      accessKeyId: environment.AWS_ACCESS_KEY_ID ?? "",
      secretAccessKey: environment.AWS_SECRET_ACCESS_KEY ?? "",
      ...(environment.AWS_SESSION_TOKEN
        ? { sessionToken: environment.AWS_SESSION_TOKEN }
        : {}),
    }),
    ...(environment[REFERENCE_ENV.awsEndpoint]
      ? { endpoint: environment[REFERENCE_ENV.awsEndpoint] as string }
      : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  };
  const trust: {
    jwks?: { keys: readonly SeifertPublicJwk[] };
    hmacKey?: Uint8Array;
  } = {};
  if (environment[REFERENCE_ENV.requestJwks])
    trust.jwks = JSON.parse(
      environment[REFERENCE_ENV.requestJwks] as string,
    ) as { keys: SeifertPublicJwk[] };
  if (environment[REFERENCE_ENV.hmacSecretArn])
    trust.hmacKey = hmacKeyOf(
      await secretString(
        environment[REFERENCE_ENV.hmacSecretArn] as string,
        aws,
      ),
    );
  if (!trust.jwks && !trust.hmacKey)
    throw new Error(
      `set ${REFERENCE_ENV.requestJwks} (auth: signature) or ${REFERENCE_ENV.hmacSecretArn} (auth: hmac)`,
    );
  const key = environment[REFERENCE_ENV.kmsKeyId]
    ? await kmsVerdictKey(environment[REFERENCE_ENV.kmsKeyId] as string, aws)
    : environment[REFERENCE_ENV.verdictJwk]
      ? await jwkVerdictKey(environment[REFERENCE_ENV.verdictJwk] as string)
      : undefined;
  if (!key)
    throw new Error(
      `set ${REFERENCE_ENV.kmsKeyId} (or ${REFERENCE_ENV.verdictJwk} outside AWS)`,
    );
  const baseURL = baseUrlOf(environment[REFERENCE_ENV.modelBaseUrl]);
  const backend = anthropicBackend({
    config: reference,
    ...(reference.backend === "anthropic"
      ? {
          // Read once per cold start: the client is built on the first review.
          apiKey: () =>
            secretString(
              required(environment, REFERENCE_ENV.apiKeySecretArn),
              aws,
            ),
        }
      : { bedrock: { region, credentials: aws.credentials } }),
    ...(baseURL ? { baseURL } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return new ReferenceReviewer({
    name,
    trust,
    backend,
    signer: key.signer,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    log:
      options.log ??
      ((event) => console.log(JSON.stringify({ reviewer: name, ...event }))),
  });
}

let cold: Promise<ReferenceReviewer> | undefined;

/** The Lambda entry point. */
export async function handler(
  event: unknown,
  context: LambdaContext,
): Promise<{ status: string; reason?: string }> {
  try {
    cold ??= reviewerFromEnvironment(process.env);
    const reviewer = await cold;
    const body = typeof event === "string" ? event : JSON.stringify(event);
    const accepted = await reviewer.accept(body);
    if (!accepted.ok) return { status: "refused", reason: accepted.reason };
    const result = await accepted.run({
      notAfter:
        Date.now() + context.getRemainingTimeInMillis() - FUNCTION_RESERVE_MS,
    });
    return { status: result.delivered ? "delivered" : "undelivered" };
  } catch (error) {
    // A configuration error: retrying the event would not help.
    cold = undefined;
    console.error(
      JSON.stringify({
        event: "reviewer-error",
        message: (error as Error).message.slice(0, 300),
      }),
    );
    return { status: "error" };
  }
}
