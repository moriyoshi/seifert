import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  abstained,
  outcomeOf,
  type ReviewBundle,
  type Reviewer,
  type ReviewOutcome,
  type ReviewRequest,
} from "@moriyoshi/seifert-core";

export interface LambdaReviewerOptions {
  region: string;
  /** A Lambda endpoint origin (`https://lambda.<region>.amazonaws.com` by default). */
  endpoint: string;
  functionArn: string;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  /** Each attempt's limit (the review's own time bounds the whole call). */
  requestTimeoutMs: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const MAX_RESPONSE_BYTES = 64 * 1024;
const DENIED = new Set([
  "AccessDeniedException",
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "CredentialsUnavailable",
]);

/**
 * A reviewer as a Lambda function (ARCHITECTURE.md, "Managed reviewers (S11a)"): a synchronous
 * `Invoke` (`RequestResponse`) whose payload is `{ planId, reviewer, attemptKey, bundle }` and
 * whose result must be exactly a verdict. A function error (`X-Amz-Function-Error`) and Lambda's
 * refusals are `refused`, throttling and unreachable endpoints `transport`, an aborted call
 * `timeout`, any other result `malformed`. Lambda has no idempotency token for `Invoke`; the
 * attempt key in the payload is the function's to deduplicate on.
 */
export class LambdaReviewer implements Reviewer {
  constructor(private readonly options: LambdaReviewerOptions) {}

  async review(
    bundle: ReviewBundle,
    request: ReviewRequest,
  ): Promise<ReviewOutcome> {
    let response: Response;
    try {
      response = await awsRequest({
        service: "lambda",
        region: this.options.region,
        url: `${this.options.endpoint}/2015-03-31/functions/${encodeURIComponent(this.options.functionArn)}/invocations`,
        method: "POST",
        body: JSON.stringify({
          planId: request.planId,
          reviewer: request.reviewer,
          attemptKey: request.attemptKey,
          bundle,
        }),
        protocol: "s3",
        allowHttpErrors: true,
        headers: {
          "content-type": "application/json",
          "x-amz-invocation-type": "RequestResponse",
        },
        credentials: this.options.credentials,
        signal: request.signal,
        requestTimeoutMs: this.options.requestTimeoutMs,
        overallTimeoutMs: this.options.requestTimeoutMs,
        ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
        ...(this.options.sleep ? { sleep: this.options.sleep } : {}),
        ...(this.options.random ? { random: this.options.random } : {}),
      });
    } catch (error) {
      if (request.signal.aborted)
        return abstained("timeout", "the invocation was aborted");
      if (error instanceof AwsRequestError) {
        if (error.code === "Timeout") return abstained("timeout", error.code);
        if (error.code && DENIED.has(error.code))
          return abstained("refused", error.code);
        return abstained("transport", error.code ?? "error");
      }
      return abstained("transport", "the invocation failed");
    }
    const text = await response.text().catch(() => undefined);
    const code = response.headers.get("x-amz-error-code");
    if (response.status === 429 || response.status >= 500)
      return abstained("transport", code ?? `HTTP ${response.status}`);
    if (response.status !== 200)
      return abstained("refused", code ?? `HTTP ${response.status}`);
    const functionError = response.headers.get("x-amz-function-error");
    if (functionError)
      return abstained(
        "refused",
        `function error (${functionError.slice(0, 64)})`,
      );
    if (
      text === undefined ||
      new TextEncoder().encode(text).length > MAX_RESPONSE_BYTES
    )
      return abstained("malformed", "the result is missing or too large");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return abstained("malformed", "the result is not JSON");
    }
    return outcomeOf(parsed);
  }
}
