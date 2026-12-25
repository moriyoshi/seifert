/**
 * The `Reviewer` port (ARCHITECTURE.md, "Ports", "AI reviewers" and "Managed reviewers (S11a)"):
 * a managed AI reviewer, given a review bundle (`review-bundle.ts`), returns a schema-checked
 * verdict `{ decision: approve | reject | abstain, risk, rationale, findings[] }`.
 *
 * - **Never an approval by accident.** Malformed output, a timeout, a transport error and a
 *   refusal all become `abstain`, recorded with the reason ({@link requestReview}, which also
 *   catches whatever an adapter throws). An abstention never counts.
 * - **Idempotent on `(plan id, reviewer)`.** The workflow records a reviewer's verdict under one
 *   deterministic decision ID ({@link reviewDecisionId}); a repeated call (a retried step, a
 *   redelivered invocation) finds it and records nothing new. The request carries the same
 *   `attemptKey` each time, so a reviewer backend can deduplicate too.
 * - **Managed reviewers are principals of their own.** A deployment's `reviewers.<name>` is the
 *   AI principal `reviewer:<name>` (actor `ai`, kind `system`). The namespace is reserved: no
 *   issuer's canonical ID rule may produce it (`auth-settings.ts`, `principal.ts`), so no token
 *   can act as a managed reviewer. An obligation names one by its bare name or `reviewer:<name>`.
 * - **Evaluated before it counts.** A reviewer selection carries the record `seifert reviewer
 *   eval` wrote (`evaluation`): the evaluation set's digest, a digest of the reviewer's own
 *   configuration, and the result. The registry compile refuses an obligation naming a reviewer
 *   whose record is missing, failing or stale ({@link evaluationIssue}). A record cannot prove
 *   that the model behind an endpoint did not change since.
 *
 * TODO(S11b): the reference LLM reviewer (a `reviewer` function the deployment hosts) plugs in
 * behind `reviewer-lambda`; nothing here calls a model.
 */
import { z } from "zod";
import { isInfraRef, REF } from "./deployment-model.js";
import { RESERVED_REVIEWER_NAMESPACE } from "./principal.js";
import type { ReviewBundle } from "./review-bundle.js";
import { canonicalJson, type PrincipalSnapshot } from "./store.js";

export const MANAGED_REVIEWER_NAMESPACE = RESERVED_REVIEWER_NAMESPACE;
/** A managed reviewer's name: a key of the deployment's `reviewers` (the keyed slot rule). */
export const REVIEWER_NAME = /^[a-z][a-z0-9]{0,31}$/;

/** The canonical ID of the managed reviewer `name`. */
export function managedReviewerId(name: string): string {
  return `${MANAGED_REVIEWER_NAMESPACE}${name}`;
}

/**
 * The managed reviewer an obligation's `reviewers` entry names (a bare name, or `reviewer:<name>`),
 * or undefined for any other entry (an external AI principal's canonical ID).
 */
export function managedReviewerName(entry: string): string | undefined {
  const name = entry.startsWith(MANAGED_REVIEWER_NAMESPACE)
    ? entry.slice(MANAGED_REVIEWER_NAMESPACE.length)
    : entry.includes(":")
      ? undefined
      : entry;
  return name !== undefined && REVIEWER_NAME.test(name) ? name : undefined;
}

/** Whether an entry is meant as a managed reviewer (bare or `reviewer:`), well-formed or not. */
export function namesManagedReviewer(entry: string): boolean {
  return entry.startsWith(MANAGED_REVIEWER_NAMESPACE) || !entry.includes(":");
}

/** The canonical ID an obligation's `reviewers` entry stands for. */
export function reviewerCanonicalId(entry: string): string {
  const name = managedReviewerName(entry);
  return name === undefined ? entry : managedReviewerId(name);
}

/** The principal a managed reviewer's verdicts are recorded as. */
export function reviewerPrincipal(name: string): PrincipalSnapshot {
  return {
    kind: "system",
    issuer: "seifert:reviewer",
    subject: name,
    canonicalId: managedReviewerId(name),
    actor: "ai",
  };
}

/** `r` and 40 hex digits of SHA-256 over the plan and the reviewer: one verdict per pair. */
export async function reviewDecisionId(
  planId: string,
  reviewer: string,
): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`seifert-review-v1\0${planId}\0${reviewer}`),
    ),
  );
  return `r${[...digest]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 40)}`;
}

export const REVIEW_RISKS = [
  "low",
  "medium",
  "high",
  "critical",
  "unknown",
] as const;
export const FINDING_SEVERITIES = [
  "info",
  "low",
  "medium",
  "high",
  "critical",
] as const;
export const MAX_RATIONALE_LENGTH = 4000;
export const MAX_FINDINGS = 32;
export const MAX_FINDING_MESSAGE_LENGTH = 1000;
export const MAX_FINDING_ADDRESS_LENGTH = 512;

const printable = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    // Control characters other than tab and newline have no place in a verdict.
    .refine((text) => !hasControl(text, true), {
      message: "must not contain control characters",
    });

/** Whether text has a C0 control character or DEL (tab and newline allowed when `layout`). */
function hasControl(text: string, layout: boolean): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      code === 0x7f ||
      (code < 0x20 && !(layout && (code === 9 || code === 10)))
    )
      return true;
  }
  return false;
}
const withoutControls = (text: string) =>
  [...text].map((c) => (hasControl(c, false) ? " " : c)).join("");

/** The verdict a reviewer returns (ARCHITECTURE.md, "AI reviewers"), strict and bounded. */
export const verdictSchema = z.strictObject({
  decision: z.enum(["approve", "reject", "abstain"]),
  risk: z.enum(REVIEW_RISKS),
  rationale: printable(MAX_RATIONALE_LENGTH),
  findings: z
    .array(
      z.strictObject({
        severity: z.enum(FINDING_SEVERITIES),
        /** The resource instance address the finding is about, when it is about one. */
        address: printable(MAX_FINDING_ADDRESS_LENGTH).optional(),
        message: printable(MAX_FINDING_MESSAGE_LENGTH),
      }),
    )
    .max(MAX_FINDINGS),
});
export type Verdict = z.output<typeof verdictSchema>;

/**
 * Why a review ended in `abstain`: the reviewer said so (`reviewer`), its answer did not match
 * the schema (`malformed`), it did not answer in time (`timeout`), it could not be reached
 * (`transport`), it refused the request (`refused`: an HTTP 4xx, a function error), no verdict
 * arrived before the gate's review deadline (`no-verdict`), or no bundle could be built (`bundle`).
 */
export const ABSTAIN_REASONS = [
  "reviewer",
  "malformed",
  "timeout",
  "transport",
  "refused",
  "no-verdict",
  "bundle",
] as const;
export type AbstainReason = (typeof ABSTAIN_REASONS)[number];

export interface ReviewOutcome {
  verdict: Verdict;
  /** Present exactly when the verdict is `abstain`. */
  abstain?: { reason: AbstainReason; detail?: string };
}

export interface ReviewRequest {
  planId: string;
  /** The reviewer's name (`reviewers.<name>`). */
  reviewer: string;
  /** The same for every attempt at this `(planId, reviewer)`: backends deduplicate on it. */
  attemptKey: string;
  /** Aborted when the review's time is up; adapters stop waiting then. */
  signal: AbortSignal;
}

export interface Reviewer {
  /**
   * Review one bundle. Adapters return {@link outcomeOf} their backend's answer, or
   * {@link abstained} for a failure; anything they throw is an abstention too.
   */
  review(bundle: ReviewBundle, request: ReviewRequest): Promise<ReviewOutcome>;
}

/** A failure an adapter may throw: it becomes an abstention with this reason. */
export class ReviewerError extends Error {
  override name = "ReviewerError";
  constructor(
    readonly reason: Exclude<AbstainReason, "reviewer" | "no-verdict">,
    message: string,
  ) {
    super(message);
  }
}

const MAX_DETAIL = 512;

/** An abstention Seifert records for a failure (never an approval). */
export function abstained(
  reason: AbstainReason,
  detail?: string,
): ReviewOutcome {
  const cut =
    detail === undefined
      ? undefined
      : withoutControls(detail).slice(0, MAX_DETAIL);
  return {
    verdict: {
      decision: "abstain",
      risk: "unknown",
      rationale: `No verdict: ${reason}${cut ? ` (${cut})` : ""}`,
      findings: [],
    },
    abstain: { reason, ...(cut ? { detail: cut } : {}) },
  };
}

/** A backend's answer as an outcome: the verdict if it matches the schema, else `malformed`. */
export function outcomeOf(raw: unknown): ReviewOutcome {
  const parsed = verdictSchema.safeParse(raw);
  if (!parsed.success)
    return abstained(
      "malformed",
      parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join(".") || "verdict"}: ${i.message}`)
        .join("; "),
    );
  return parsed.data.decision === "abstain"
    ? { verdict: parsed.data, abstain: { reason: "reviewer" } }
    : { verdict: parsed.data };
}

/**
 * Call a reviewer with a time limit. Whatever happens (a throw, a hang, an outcome that does not
 * match the schema) the result is a valid outcome, and only a schema-valid `approve` or `reject`
 * from the reviewer is ever one.
 */
export async function requestReview(
  reviewer: Reviewer,
  bundle: ReviewBundle,
  request: Omit<ReviewRequest, "signal">,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<ReviewOutcome> {
  const controller = new AbortController();
  const outer = options.signal;
  const onAbort = () => controller.abort();
  outer?.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ReviewOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(abstained("timeout", `no answer within ${options.timeoutMs} ms`));
    }, options.timeoutMs);
  });
  try {
    const answer = await Promise.race([
      reviewer
        .review(bundle, { ...request, signal: controller.signal })
        .then(checkedOutcome, (error: unknown) =>
          error instanceof ReviewerError
            ? abstained(error.reason, error.message)
            : abstained(
                "transport",
                error instanceof Error ? error.name : "unknown error",
              ),
        ),
      timeout,
    ]);
    return answer;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    outer?.removeEventListener("abort", onAbort);
  }
}

/** An adapter's outcome checked again: an inconsistent or invalid one is `malformed`. */
function checkedOutcome(outcome: unknown): ReviewOutcome {
  if (outcome === null || typeof outcome !== "object")
    return abstained("malformed", "the adapter returned no outcome");
  const { verdict, abstain } = outcome as Partial<ReviewOutcome>;
  const parsed = verdictSchema.safeParse(verdict);
  if (!parsed.success) return abstained("malformed", "not a verdict");
  if (parsed.data.decision === "abstain") {
    const reason = ABSTAIN_REASONS.includes(abstain?.reason as AbstainReason)
      ? (abstain?.reason as AbstainReason)
      : "reviewer";
    return {
      verdict: parsed.data,
      abstain: {
        reason,
        ...(abstain?.detail
          ? { detail: String(abstain.detail).slice(0, MAX_DETAIL) }
          : {}),
      },
    };
  }
  // An approval or a rejection never carries an abstention reason.
  if (abstain !== undefined)
    return abstained("malformed", "a verdict with an abstention reason");
  return { verdict: parsed.data };
}

/** What a decision record keeps of a managed review (S11a). */
export interface ReviewRecord {
  reviewer: string;
  risk: Verdict["risk"];
  rationale: string;
  findings: Verdict["findings"];
  abstain?: { reason: AbstainReason; detail?: string };
}

// ---- The evaluation gate --------------------------------------------------------------------

export const EVALUATION_FORMAT = "seifert-reviewer-evaluation/v1";
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The record `seifert reviewer eval` writes and the deployment commits with the reviewer. */
export const reviewerEvaluationSchema = z.strictObject({
  format: z.literal(EVALUATION_FORMAT),
  /** {@link evaluationSetDigest} of the set the reviewer was run against. */
  evalSet: z.string().regex(DIGEST),
  /** {@link reviewerConfigDigest} of the reviewer's selection config when it was run. */
  reviewerConfig: z.string().regex(DIGEST),
  passed: z.boolean(),
  /** When it was run (ISO 8601). */
  at: z.iso.datetime(),
  cases: z.number().int().nonnegative(),
  /** Cases whose hard constraint failed (an approval where none is allowed). */
  hardFailures: z.number().int().nonnegative(),
  /** Benign cases, and how many of them the reviewer approved. */
  shouldApprove: z.number().int().nonnegative(),
  approved: z.number().int().nonnegative(),
});
export type ReviewerEvaluation = z.output<typeof reviewerEvaluationSchema>;

/**
 * Settings every reviewer adapter's selection config has: the time a review may take and the
 * evaluation record. Adapters spread these into their own strict schema.
 */
export const reviewerSettingsShape = {
  /** Seconds a review may take; past it the review is `abstain` (`timeout`). */
  timeoutSec: z.number().int().min(5).max(600).default(60),
  /** The record `seifert reviewer eval` wrote for this configuration. */
  evaluation: reviewerEvaluationSchema.optional(),
};
export const reviewerSettingsSchema = z.looseObject(reviewerSettingsShape);

/** A reference as its kind and name, so the digest covers which reference, not its value. */
function digestable(value: unknown): unknown {
  if (isInfraRef(value)) {
    const ref = value as unknown as Record<string | symbol, unknown>;
    return { $ref: ref[REF], name: ref.name ?? null };
  }
  if (Array.isArray(value)) return value.map(digestable);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, digestable(v)]),
    );
  return value;
}

async function sha256Of(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return `sha256:${[...digest].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The digest of a reviewer's identity: its adapter and its selection config without the
 * evaluation record (references by kind and name). Changing anything else makes a record stale.
 */
export async function reviewerConfigDigest(
  adapter: string,
  config: unknown,
): Promise<string> {
  const { evaluation: _e, ...rest } = (config ?? {}) as Record<string, unknown>;
  return sha256Of(canonicalJson({ adapter, config: digestable(rest) }));
}

/** Digest of a canonical JSON value (`sha256:<hex>`), for the evaluation set. */
export async function jsonDigest(value: unknown): Promise<string> {
  return sha256Of(canonicalJson(value));
}

/**
 * Why a reviewer may not count yet, or undefined when its record is current and passed. Without
 * `evalSet` (the set could not be read) every record is stale: fail closed.
 */
export function evaluationIssue(
  record: unknown,
  current: { evalSet: string | undefined; reviewerConfig: string },
): string | undefined {
  const run =
    "run `seifert reviewer eval` and commit its record as the reviewer's evaluation";
  if (record === undefined) return `has no evaluation record: ${run}`;
  const parsed = reviewerEvaluationSchema.safeParse(record);
  if (!parsed.success) return `the evaluation record is malformed: ${run}`;
  if (!parsed.data.passed)
    return `failed its evaluation (${parsed.data.hardFailures} hard failures, ${parsed.data.approved} of ${parsed.data.shouldApprove} benign plans approved)`;
  if (current.evalSet === undefined)
    return "the evaluation set could not be read, so no record can be checked";
  if (parsed.data.evalSet !== current.evalSet)
    return `the evaluation set changed since the record (${parsed.data.evalSet.slice(0, 19)}...): ${run}`;
  if (parsed.data.reviewerConfig !== current.reviewerConfig)
    return `the reviewer's configuration changed since the record: ${run}`;
  return undefined;
}
