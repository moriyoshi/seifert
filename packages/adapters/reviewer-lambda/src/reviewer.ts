import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  type DeliveryResult,
  encodeReviewRequest,
  type RequestAuth,
  type ReviewDelivery,
  type Reviewer,
} from "@moriyoshi/seifert-core";
import { MAX_EVENT_BYTES } from "./deployment.js";

export interface LambdaReviewerOptions {
  region: string;
  /** A Lambda endpoint origin (`https://lambda.<region>.amazonaws.com` by default). */
  endpoint: string;
  functionArn: string;
  auth: RequestAuth;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const DENIED = new Set([
  "AccessDeniedException",
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "CredentialsUnavailable",
]);

/**
 * A reviewer as a Lambda function (ARCHITECTURE.md, "Managed reviewers (S11a)"): an asynchronous
 * `Invoke` (`X-Amz-Invocation-Type: Event`) whose payload is the request body of
 * `review-protocol.ts`; Lambda answers `202` once it has queued the event, and the function
 * delivers its signed verdict to the request's callback URL. Lambda's refusals are `refused`,
 * throttling and unreachable endpoints `transport`, an aborted call `timeout`, any other answer
 * `malformed`. An event over Lambda's asynchronous limit is refused before sending. Lambda has no
 * idempotency token for `Invoke`; the attempt key in the request is the function's to deduplicate
 * on (Lambda may also deliver an event twice).
 */
export class LambdaReviewer implements Reviewer {
  constructor(private readonly options: LambdaReviewerOptions) {}

  async request(delivery: ReviewDelivery): Promise<DeliveryResult> {
    const body = await encodeReviewRequest(
      this.options.auth,
      delivery.claims,
      delivery.bundle,
    );
    const size = new TextEncoder().encode(body).length;
    if (size > MAX_EVENT_BYTES)
      return {
        accepted: false,
        reason: "refused",
        detail: `the event is ${size} bytes, over Lambda's ${MAX_EVENT_BYTES} for an asynchronous invocation`,
      };
    let response: Response;
    try {
      response = await awsRequest({
        service: "lambda",
        region: this.options.region,
        url: `${this.options.endpoint}/2015-03-31/functions/${encodeURIComponent(this.options.functionArn)}/invocations`,
        method: "POST",
        body,
        protocol: "s3",
        allowHttpErrors: true,
        headers: {
          "content-type": "application/json",
          "x-amz-invocation-type": "Event",
        },
        credentials: this.options.credentials,
        signal: delivery.signal,
        ...(this.options.requestTimeoutMs
          ? {
              requestTimeoutMs: this.options.requestTimeoutMs,
              overallTimeoutMs: this.options.requestTimeoutMs,
            }
          : {}),
        ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
        ...(this.options.sleep ? { sleep: this.options.sleep } : {}),
        ...(this.options.random ? { random: this.options.random } : {}),
      });
    } catch (error) {
      if (delivery.signal.aborted)
        return {
          accepted: false,
          reason: "timeout",
          detail: "the invocation was aborted",
        };
      if (error instanceof AwsRequestError) {
        if (error.code === "Timeout")
          return { accepted: false, reason: "timeout", detail: error.code };
        if (error.code && DENIED.has(error.code))
          return { accepted: false, reason: "refused", detail: error.code };
        return {
          accepted: false,
          reason: "transport",
          detail: error.code ?? "error",
        };
      }
      return {
        accepted: false,
        reason: "transport",
        detail: "the invocation failed",
      };
    }
    await response.body?.cancel().catch(() => {});
    const code = response.headers.get("x-amz-error-code") ?? undefined;
    if (response.status === 202) return { accepted: true };
    if (response.status === 429 || response.status >= 500)
      return {
        accepted: false,
        reason: "transport",
        detail: code ?? `HTTP ${response.status}`,
      };
    if (response.status >= 400)
      return {
        accepted: false,
        reason: "refused",
        detail: code ?? `HTTP ${response.status}`,
      };
    return {
      accepted: false,
      reason: "malformed",
      detail: `HTTP ${response.status}, not 202 (was the event queued?)`,
    };
  }
}
