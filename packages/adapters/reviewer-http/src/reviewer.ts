import {
  type DeliveryResult,
  encodeReviewRequest,
  type RequestAuth,
  type ReviewDelivery,
  type Reviewer,
} from "@moriyoshi/seifert-core";

export interface HttpReviewerOptions {
  url: string;
  auth: RequestAuth;
  fetch?: typeof fetch;
}

/**
 * A reviewer behind an HTTPS endpoint (ARCHITECTURE.md, "Managed reviewers (S11a)"). Each review
 * is one `POST` of the request body (`review-protocol.ts`: the claims signed with the deployment's
 * signer or MACed with the shared key, and the bundle's text) with `idempotency-key` (the attempt
 * key, the same on every redelivery). Redirects are not followed. Only `202 Accepted` is an
 * acceptance: a 4xx is `refused`, a 5xx or an unreachable endpoint `transport`, an aborted
 * request `timeout`, anything else `malformed`. The verdict arrives later, signed, at the
 * request's callback URL; nothing in this answer is trusted.
 */
export class HttpReviewer implements Reviewer {
  constructor(private readonly options: HttpReviewerOptions) {}

  async request(delivery: ReviewDelivery): Promise<DeliveryResult> {
    const body = await encodeReviewRequest(
      this.options.auth,
      delivery.claims,
      delivery.bundle,
    );
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(this.options.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": delivery.claims.attemptKey,
          "x-seifert-reviewer": delivery.claims.reviewer,
        },
        body,
        redirect: "error",
        signal: delivery.signal,
      });
    } catch (error) {
      return delivery.signal.aborted
        ? {
            accepted: false,
            reason: "timeout",
            detail: "the request was aborted",
          }
        : {
            accepted: false,
            reason: "transport",
            detail:
              error instanceof Error
                ? error.name
                : "the endpoint is unreachable",
          };
    }
    await response.body?.cancel().catch(() => {});
    if (response.status === 202) return { accepted: true };
    if (response.status >= 400 && response.status < 500)
      return {
        accepted: false,
        reason: "refused",
        detail: `HTTP ${response.status}`,
      };
    if (response.status >= 500)
      return {
        accepted: false,
        reason: "transport",
        detail: `HTTP ${response.status}`,
      };
    return {
      accepted: false,
      reason: "malformed",
      detail: `HTTP ${response.status}, not 202 Accepted`,
    };
  }
}
