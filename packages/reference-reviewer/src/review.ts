import {
  MAX_VERDICT_JWS_BYTES,
  REFERENCE_SYSTEM_PROMPT,
  type ReviewRequestClaims,
  type SeifertPublicJwk,
  signVerdictWith,
  type Verdict,
  type VerdictSigner,
  verdictSchema,
  verifyReviewRequest,
} from "@moriyoshi/seifert-core";
import type { ModelAnswer, ModelBackend } from "./backend.js";

/**
 * The reference reviewer's engine (ARCHITECTURE.md, "The reference reviewer (S11b)"): verify
 * Seifert's request, ask the model, build and sign the verdict, deliver it to the callback.
 *
 * - **Nothing the model says is trusted beyond the verdict's fields.** The signed claims' plan,
 *   reviewer, attempt key and bundle digest come from the verified request; the model's output is
 *   checked with Seifert's own strict verdict schema, and anything else (no answer, a refusal, a
 *   cut-off answer, malformed JSON, fields out of schema, an oversized verdict) is sent as this
 *   reviewer's `abstain` with the reason.
 * - **A request that does not verify is refused before any model call.**
 * - **One review per attempt** in this process: a redelivered request (Lambda may deliver an event
 *   twice) joins the review already running. Seifert records the first valid verdict only.
 * - **Logs** carry the plan ID, the decision and short reasons; never the bundle, the request's
 *   untrusted values, the model's raw output or any key.
 */

/** Time kept back from the review's deadline for signing and delivering the verdict. */
export const DELIVERY_RESERVE_MS = 15_000;
/** A review never runs longer than this in one process (Lambda: 15 minutes at most anyway). */
export const MAX_REVIEW_MS = 60 * 60 * 1000;
const MAX_REASON = 300;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

export type ReviewLog = (
  event: Record<string, string | number | boolean>,
) => void;

export interface ReferenceReviewerOptions {
  /** The reviewer's name: it answers requests for `reviewer:<name>` only. */
  name: string;
  /** Seifert's public keys (`auth: signature`) or the shared key (`auth: hmac`). */
  trust: { jwks?: { keys: readonly SeifertPublicJwk[] }; hmacKey?: Uint8Array };
  backend: ModelBackend;
  signer: VerdictSigner;
  /** For the callback. */
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: ReviewLog;
}

export interface ReviewResult {
  planId: string;
  decision: Verdict["decision"];
  /** Why the reviewer abstained on its own (no model answer, out of schema, ...). */
  reason?: string;
  delivered: boolean;
  deliveryStatus?: number;
}

export type Accepted =
  | {
      ok: true;
      claims: ReviewRequestClaims;
      /** Run the review; resolves when the verdict was delivered or could not be. Never throws. */
      run(options?: {
        notAfter?: number;
        signal?: AbortSignal;
      }): Promise<ReviewResult>;
    }
  | { ok: false; reason: string };

const cut = (text: string) =>
  [...text]
    .map((c) => (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f ? " " : c))
    .join("")
    .slice(0, MAX_REASON);

/** The verdict this reviewer sends when it cannot judge: an abstention, never an approval. */
export function abstainVerdict(reason: string): Verdict {
  return {
    decision: "abstain",
    risk: "unknown",
    rationale: `The reference reviewer abstained: ${cut(reason)}`,
    findings: [],
  };
}

/** The model's answer as a verdict: Seifert's strict schema decides, anything else abstains. */
export function verdictOf(answer: ModelAnswer): {
  verdict: Verdict;
  reason?: string;
} {
  if (!answer.ok)
    return { verdict: abstainVerdict(answer.reason), reason: answer.reason };
  const parsed = verdictSchema.safeParse(answer.output);
  if (!parsed.success) {
    const reason = `the model's verdict is out of schema (${parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".") || "verdict"}: ${i.message}`)
      .join("; ")})`;
    return { verdict: abstainVerdict(reason), reason };
  }
  const verdict = parsed.data;
  if (answer.note) {
    const rationale = `${verdict.rationale} (${answer.note})`;
    if (verdictSchema.safeParse({ ...verdict, rationale }).success)
      return { verdict: { ...verdict, rationale } };
  }
  return { verdict };
}

/** `https`, or plain `http` to a loopback address only (as Seifert's own rule). */
function callbackIssue(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "the callback URL is not a URL";
  }
  if (url.username || url.password)
    return "the callback URL carries credentials";
  if (url.protocol === "https:") return undefined;
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return undefined;
  return "the callback URL must be https (plain http only to loopback)";
}

export class ReferenceReviewer {
  private readonly running = new Map<string, Promise<ReviewResult>>();
  private readonly now: () => number;
  private readonly log: ReviewLog;

  constructor(private readonly options: ReferenceReviewerOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  get audience(): string {
    return `reviewer:${this.options.name}`;
  }

  /** Verify a request body (`{ request, hmac?, bundle }` JSON). No model call happens here. */
  async accept(body: string): Promise<Accepted> {
    const checked = await verifyReviewRequest(body, {
      ...(this.options.trust.jwks ? { jwks: this.options.trust.jwks } : {}),
      ...(this.options.trust.hmacKey
        ? { hmacKey: this.options.trust.hmacKey }
        : {}),
      audience: this.audience,
      now: this.now(),
    });
    if (!checked.ok) {
      this.log({ event: "request-refused", reason: checked.reason });
      return { ok: false, reason: checked.reason };
    }
    const { claims, bundle } = checked;
    if (claims.reviewer !== this.options.name) {
      this.log({ event: "request-refused", reason: "another reviewer" });
      return { ok: false, reason: "another reviewer" };
    }
    const issue = callbackIssue(claims.callbackUrl);
    if (issue) {
      this.log({ event: "request-refused", reason: issue });
      return { ok: false, reason: issue };
    }
    return {
      ok: true,
      claims,
      run: (runOptions = {}) => {
        const key = claims.attemptKey;
        const existing = this.running.get(key);
        if (existing) return existing;
        const review = this.review(claims, bundle, runOptions).catch(
          (): ReviewResult => ({
            planId: claims.planId,
            decision: "abstain",
            reason: "internal error",
            delivered: false,
          }),
        );
        this.running.set(key, review);
        // Remember finished attempts for a while (redeliveries), bounded.
        void review.then(() => {
          if (this.running.size > 1000) {
            const first = this.running.keys().next().value;
            if (first !== undefined) this.running.delete(first);
          }
        });
        return review;
      },
    };
  }

  private async review(
    claims: ReviewRequestClaims,
    bundle: string,
    runOptions: { notAfter?: number; signal?: AbortSignal },
  ): Promise<ReviewResult> {
    const started = this.now();
    const deadline = Math.min(
      claims.exp * 1000,
      started + MAX_REVIEW_MS,
      runOptions.notAfter ?? Number.POSITIVE_INFINITY,
    );
    const modelDeadline = deadline - DELIVERY_RESERVE_MS;
    let answer: ModelAnswer;
    if (modelDeadline <= started)
      answer = { ok: false, reason: "no time left for a review" };
    else {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        modelDeadline - started,
      );
      const onAbort = () => controller.abort();
      runOptions.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        answer = await this.options.backend
          .ask({
            system: REFERENCE_SYSTEM_PROMPT,
            bundle,
            signal: controller.signal,
            deadline: modelDeadline,
          })
          .catch(
            () => ({ ok: false, reason: "the model call failed" }) as const,
          );
        if (controller.signal.aborted && !answer.ok)
          answer = {
            ok: false,
            reason: runOptions.signal?.aborted
              ? "the reviewer is shutting down"
              : `no answer before the review's deadline (${answer.reason})`,
          };
      } finally {
        clearTimeout(timer);
        runOptions.signal?.removeEventListener("abort", onAbort);
      }
    }
    let { verdict, reason } = verdictOf(answer);
    let jws = await this.sign(claims, verdict);
    if (new TextEncoder().encode(jws).length > MAX_VERDICT_JWS_BYTES) {
      reason = "the verdict is too large to deliver";
      verdict = abstainVerdict(reason);
      jws = await this.sign(claims, verdict);
    }
    const delivery = await this.deliver(claims, jws, deadline);
    this.log({
      event: "review",
      planId: claims.planId,
      reviewer: claims.reviewer,
      backend: this.options.backend.id,
      ...(answer.ok ? { model: answer.model } : {}),
      decision: verdict.decision,
      ...(reason ? { reason: cut(reason) } : {}),
      ...(answer.ok && answer.usage?.inputTokens !== undefined
        ? { inputTokens: answer.usage.inputTokens }
        : {}),
      ...(answer.ok && answer.usage?.outputTokens !== undefined
        ? { outputTokens: answer.usage.outputTokens }
        : {}),
      delivered: delivery.delivered,
      ...(delivery.status !== undefined ? { status: delivery.status } : {}),
      ms: this.now() - started,
    });
    return {
      planId: claims.planId,
      decision: verdict.decision,
      ...(reason ? { reason } : {}),
      delivered: delivery.delivered,
      ...(delivery.status !== undefined
        ? { deliveryStatus: delivery.status }
        : {}),
    };
  }

  private sign(claims: ReviewRequestClaims, verdict: Verdict): Promise<string> {
    return signVerdictWith(this.options.signer, {
      planId: claims.planId,
      reviewer: claims.reviewer,
      attemptKey: claims.attemptKey,
      bundleDigest: claims.bundleDigest,
      issuedAt: Math.floor(this.now() / 1000),
      verdict,
    });
  }

  /**
   * POST `{ verdict }` to the callback, no redirects. 202 (or 200) is delivered, 409 means a verdict
   * is already recorded, another 4xx stops; network errors, 429 and 5xx are retried with backoff
   * until the review's deadline.
   */
  private async deliver(
    claims: ReviewRequestClaims,
    jws: string,
    deadline: number,
  ): Promise<{ delivered: boolean; status?: number }> {
    const doFetch = this.options.fetch ?? fetch;
    const sleep =
      this.options.sleep ??
      ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let status: number | undefined;
    for (let attempt = 0; ; attempt++) {
      const remaining = deadline - this.now();
      if (remaining <= 0)
        return { delivered: false, ...(status ? { status } : {}) };
      try {
        const response = await doFetch(claims.callbackUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ verdict: jws }),
          redirect: "manual",
          signal: AbortSignal.timeout(Math.min(remaining, 30_000)),
        });
        status = response.status;
        await response.body?.cancel().catch(() => {});
        if (status === 200 || status === 202)
          return { delivered: true, status };
        if (status === 409) return { delivered: false, status };
        if (status >= 300 && status < 500 && status !== 429)
          return { delivered: false, status };
      } catch {
        // Network error or the per-call timeout: retry.
      }
      await sleep(Math.min(500 * 2 ** Math.min(attempt, 5), 15_000));
    }
  }
}
