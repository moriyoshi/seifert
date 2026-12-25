import {
  abstained,
  outcomeOf,
  type ReviewBundle,
  type Reviewer,
  type ReviewOutcome,
  type ReviewRequest,
} from "@moriyoshi/seifert-core";

export interface HttpReviewerOptions {
  url: string;
  /** The HMAC-SHA-256 key shared with the endpoint (at least 32 bytes). */
  key: Uint8Array;
  fetch?: typeof fetch;
  /** Epoch milliseconds (the signature's timestamp). */
  now?: () => number;
}

/** The largest answer read: a verdict is a few KiB; anything larger is not one. */
const MAX_RESPONSE_BYTES = 64 * 1024;
const SIGNATURE_VERSION = "v1";

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/**
 * The string the signature covers: the version, the timestamp (Unix seconds), the attempt key and
 * the body, newline-separated. An endpoint recomputes it with the shared key, compares in constant
 * time and refuses a timestamp more than a few minutes off (a replay) or a body it cannot verify.
 */
export function signedPayload(
  timestamp: number,
  attemptKey: string,
  body: string,
): string {
  return `${SIGNATURE_VERSION}\n${timestamp}\n${attemptKey}\n${body}`;
}

export async function signature(
  key: Uint8Array,
  payload: string,
): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(payload),
  );
  return `${SIGNATURE_VERSION}=${hex(mac)}`;
}

/** Read at most `max` bytes of a body, or undefined when it is longer. */
async function boundedText(
  response: Response,
  max: number,
): Promise<string | undefined> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(all);
}

/**
 * A reviewer behind an HTTPS endpoint (ARCHITECTURE.md, "Managed reviewers (S11a)"). Each review
 * is one `POST` of `{ planId, reviewer, attemptKey, bundle }` (JSON) with `idempotency-key` (the
 * attempt key, the same on every retry), `x-seifert-timestamp` and `x-seifert-signature`
 * (HMAC-SHA-256, {@link signedPayload}). Redirects are not followed. The answer must be `200` with
 * `application/json` holding exactly a verdict; anything else is an abstention: a 4xx is
 * `refused`, a 5xx or an unreachable endpoint `transport`, an aborted request `timeout`, and any
 * other body `malformed`.
 */
export class HttpReviewer implements Reviewer {
  constructor(private readonly options: HttpReviewerOptions) {}

  async review(
    bundle: ReviewBundle,
    request: ReviewRequest,
  ): Promise<ReviewOutcome> {
    const body = JSON.stringify({
      planId: request.planId,
      reviewer: request.reviewer,
      attemptKey: request.attemptKey,
      bundle,
    });
    const timestamp = Math.floor((this.options.now ?? Date.now)() / 1000);
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(this.options.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "idempotency-key": request.attemptKey,
          "x-seifert-reviewer": request.reviewer,
          "x-seifert-plan": request.planId,
          "x-seifert-timestamp": String(timestamp),
          "x-seifert-signature": await signature(
            this.options.key,
            signedPayload(timestamp, request.attemptKey, body),
          ),
        },
        body,
        redirect: "error",
        signal: request.signal,
      });
    } catch (error) {
      return request.signal.aborted
        ? abstained("timeout", "the request was aborted")
        : abstained(
            "transport",
            error instanceof Error ? error.name : "the endpoint is unreachable",
          );
    }
    if (response.status >= 400 && response.status < 500) {
      await response.body?.cancel();
      return abstained("refused", `HTTP ${response.status}`);
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      return abstained(
        response.status >= 500 ? "transport" : "malformed",
        `HTTP ${response.status}`,
      );
    }
    const type = response.headers.get("content-type") ?? "";
    if (!/^application\/json(\s*;|$)/i.test(type)) {
      await response.body?.cancel();
      return abstained("malformed", "the answer is not application/json");
    }
    let text: string | undefined;
    try {
      text = await boundedText(response, MAX_RESPONSE_BYTES);
    } catch {
      return request.signal.aborted
        ? abstained("timeout", "the answer was cut off")
        : abstained("malformed", "the answer is not UTF-8");
    }
    if (text === undefined)
      return abstained(
        "malformed",
        `the answer is larger than ${MAX_RESPONSE_BYTES} bytes`,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return abstained("malformed", "the answer is not JSON");
    }
    return outcomeOf(parsed);
  }
}
