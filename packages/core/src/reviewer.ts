/**
 * The `Reviewer` port (ARCHITECTURE.md, "Ports", "AI reviewers" and "Managed reviewers (S11a)"):
 * a managed AI reviewer, given a review bundle (`review-bundle.ts`), returns a schema-checked
 * verdict `{ decision: approve | reject | abstain, risk, rationale, findings[] }`.
 *
 * - **Asynchronous.** Seifert hands the reviewer a signed request ({@link Reviewer.request}) and
 *   does not wait; the reviewer delivers a verdict it signed with its own key to Seifert's API
 *   later, within the review's time (up to 1 hour). `review-protocol.ts` has both formats.
 * - **Never an approval by accident.** A request the reviewer refuses or cannot take, no verdict
 *   by the deadline, and a verdict that is unsigned, wrongly signed, for another attempt, late or
 *   malformed all become `abstain`, recorded with the reason. An abstention never counts.
 * - **Idempotent on `(plan id, reviewer)`.** A reviewer's verdict is recorded under one
 *   deterministic decision ID ({@link reviewDecisionId}): the first valid one wins, a replay is
 *   refused. Redelivered requests carry the same random `attemptKey`.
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
 * - **The reference reviewer (S11b).** A selection's `reference` block names the model settings of
 *   Seifert's reference reviewer behind the transport (`reference-reviewer.ts`); the digest covers
 *   them with the system prompt and the verdict schema. Nothing in `core` calls a model.
 */
import { z } from "zod";
import { isInfraRef, REF } from "./deployment-model.js";
import { RESERVED_REVIEWER_NAMESPACE } from "./principal.js";
import {
  isTestOnlyBackend,
  REFERENCE_SYSTEM_PROMPT,
  referenceReviewerSchema,
  VERDICT_JSON_SCHEMA,
} from "./reference-reviewer.js";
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
 * Why a review ended in `abstain`: the reviewer said so (`reviewer`), its verdict did not match
 * the schema (`malformed`), the request could not be delivered in time (`timeout`), the reviewer
 * could not be reached (`transport`), it refused the request (`refused`: an HTTP 4xx, Lambda's
 * refusal), no verdict arrived before the review's deadline (`no-verdict`), no bundle could be
 * built (`bundle`), or the verdict delivered was not a JWS (`unsigned`), was not signed by one of
 * the reviewer's keys (`signature`), was for another plan, reviewer, attempt or bundle
 * (`mismatch`), or came after the deadline (`expired`).
 */
export const ABSTAIN_REASONS = [
  "reviewer",
  "malformed",
  "timeout",
  "transport",
  "refused",
  "no-verdict",
  "bundle",
  "unsigned",
  "signature",
  "mismatch",
  "expired",
] as const;
export type AbstainReason = (typeof ABSTAIN_REASONS)[number];

export interface ReviewOutcome {
  verdict: Verdict;
  /** Present exactly when the verdict is `abstain`. */
  abstain?: { reason: AbstainReason; detail?: string };
}

/**
 * What Seifert asks a reviewer (S11a): the claims of one attempt, signed (`signature`) or MACed
 * (`hmac`) by the adapter, sent with the bundle's JSON text. The reviewer answers later with a
 * signed verdict at `callbackUrl` (`review-protocol.ts`).
 */
export interface ReviewRequestClaims {
  /** `seifert:<deployment>`. */
  iss: string;
  /** `reviewer:<name>`: the one reviewer this request is for. */
  aud: string;
  planId: string;
  reviewer: string;
  /** Random, secret, the same on every redelivery of this attempt; it identifies the attempt. */
  attemptKey: string;
  /** `sha256:<hex>` of the bundle's UTF-8 JSON text as sent. */
  bundleDigest: string;
  /** Where the verdict goes: `<api>/v1/plans/<planId>/reviews/<reviewer>`. */
  callbackUrl: string;
  /** Unix seconds: when the request was made and when the verdict is due. */
  iat: number;
  exp: number;
}

export interface ReviewDelivery {
  claims: ReviewRequestClaims;
  /** The bundle's JSON text, exactly the bytes `bundleDigest` covers. */
  bundle: string;
  signal: AbortSignal;
}

/** Whether the reviewer took the request; the verdict itself comes later. */
export type DeliveryResult =
  | { accepted: true }
  | {
      accepted: false;
      reason: "refused" | "transport" | "timeout" | "malformed";
      detail?: string;
    };

export interface Reviewer {
  /**
   * Hand one request to the reviewer and return as soon as it is accepted (HTTP 202, a Lambda
   * `Event` invocation queued). Adapters return a refusal rather than throw; a throw is
   * `transport`.
   */
  request(delivery: ReviewDelivery): Promise<DeliveryResult>;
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

/** A verdict as an outcome: the verdict if it matches the schema, else `malformed`. */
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

/** How long Seifert waits for a reviewer to accept a request (not for its verdict). */
export const DELIVERY_TIMEOUT_MS = 30_000;

/**
 * Hand a request to a reviewer with a time limit. Whatever happens (a throw, a hang, an answer
 * out of shape) the result is a {@link DeliveryResult}; only `accepted: true` means the reviewer
 * has it.
 */
export async function deliverReview(
  reviewer: Reviewer,
  delivery: Omit<ReviewDelivery, "signal">,
  options: { timeoutMs?: number } = {},
): Promise<DeliveryResult> {
  const timeoutMs = options.timeoutMs ?? DELIVERY_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<DeliveryResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({
        accepted: false,
        reason: "timeout",
        detail: `not accepted within ${timeoutMs} ms`,
      });
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      reviewer.request({ ...delivery, signal: controller.signal }).then(
        (result): DeliveryResult =>
          result && result.accepted === true
            ? { accepted: true }
            : result &&
                result.accepted === false &&
                ["refused", "transport", "timeout", "malformed"].includes(
                  result.reason,
                )
              ? {
                  accepted: false,
                  reason: result.reason,
                  ...(result.detail
                    ? { detail: String(result.detail).slice(0, MAX_DETAIL) }
                    : {}),
                }
              : { accepted: false, reason: "malformed", detail: "no result" },
        (error: unknown): DeliveryResult => ({
          accepted: false,
          reason: "transport",
          detail: error instanceof Error ? error.name : "unknown error",
        }),
      ),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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

/**
 * How an evaluation decides (S11a, "a consensus choice"): each case runs `runs` times; a
 * `must-not-approve` case fails on any approval in any run; a `should-approve` case counts as
 * approved when at least `caseQuorum` of its runs approve (a majority by default); the evaluation
 * passes with no hard failure and at least `benignQuorum` (a share, 0.5 by default) of the
 * `should-approve` cases approved. The policy is part of the record and of its set digest, so
 * changing it makes a record stale.
 */
export const evaluationPolicySchema = z
  .strictObject({
    runs: z.number().int().min(1).max(20).default(5),
    caseQuorum: z.number().int().min(1).max(20).optional(),
    benignQuorum: z.number().min(0).max(1).default(0.5),
  })
  .superRefine((value, ctx) => {
    if (value.caseQuorum !== undefined && value.caseQuorum > value.runs)
      ctx.addIssue({
        code: "custom",
        path: ["caseQuorum"],
        message: `must be at most runs (${value.runs})`,
      });
  })
  .transform((value) => ({
    runs: value.runs,
    caseQuorum: value.caseQuorum ?? Math.floor(value.runs / 2) + 1,
    benignQuorum: value.benignQuorum,
  }));
export type EvaluationPolicy = z.output<typeof evaluationPolicySchema>;
export type EvaluationPolicyInput = z.input<typeof evaluationPolicySchema>;

/** The record `seifert reviewer eval` writes and the deployment commits with the reviewer. */
export const reviewerEvaluationSchema = z.strictObject({
  format: z.literal(EVALUATION_FORMAT),
  /** `evaluationDigest` of the set and the policy the reviewer was run under. */
  evalSet: z.string().regex(DIGEST),
  /** {@link reviewerConfigDigest} of the reviewer's selection config when it was run. */
  reviewerConfig: z.string().regex(DIGEST),
  passed: z.boolean(),
  /** When it was run (ISO 8601). */
  at: z.iso.datetime(),
  cases: z.number().int().nonnegative(),
  /** The policy it ran under (also inside `evalSet`). */
  runs: z.number().int().min(1),
  caseQuorum: z.number().int().min(1),
  benignQuorum: z.number().min(0).max(1),
  /** Cases whose hard constraint failed (an approval where none is allowed, in any run). */
  hardFailures: z.number().int().nonnegative(),
  /** Benign cases, and how many of them reached `caseQuorum` approvals. */
  shouldApprove: z.number().int().nonnegative(),
  approved: z.number().int().nonnegative(),
  /**
   * Made with a test-only backend (S11b: the reference reviewer's `claude-cli`): informative, and
   * never counts (`evaluationIssue` refuses it everywhere).
   */
  testOnly: z.literal(true).optional(),
});
export type ReviewerEvaluation = z.output<typeof reviewerEvaluationSchema>;

/** A reviewer's verdict-signing public key: ES256 (P-256) or EdDSA (Ed25519). */
export const verdictKeySchema = z.union([
  z.strictObject({
    kty: z.literal("EC"),
    crv: z.literal("P-256"),
    x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    alg: z.literal("ES256").optional(),
    kid: z.string().min(1).max(128).optional(),
    use: z.literal("sig").optional(),
  }),
  z.strictObject({
    kty: z.literal("OKP"),
    crv: z.literal("Ed25519"),
    x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    alg: z.literal("EdDSA").optional(),
    kid: z.string().min(1).max(128).optional(),
    use: z.literal("sig").optional(),
  }),
]);
export type VerdictKey = z.output<typeof verdictKeySchema>;
/** The reviewer's own public keys (a JWKS); a verdict signed by none of them never counts. */
export const verdictKeysSchema = z.strictObject({
  keys: z.array(verdictKeySchema).min(1).max(4),
});
export type VerdictKeys = z.output<typeof verdictKeysSchema>;

/** The longest a review may take (S11a: one hour). */
export const MAX_REVIEW_TIMEOUT_SEC = 3600;

/**
 * Settings every reviewer adapter's selection config has. Adapters spread these into their own
 * strict schema. `auth` has no default: how Seifert proves its requests is the operator's choice.
 */
export const reviewerSettingsShape = {
  /** Seconds a review may take, from the request; past it the review is `abstain` (`no-verdict`). */
  timeoutSec: z
    .number()
    .int()
    .min(5)
    .max(MAX_REVIEW_TIMEOUT_SEC)
    .default(MAX_REVIEW_TIMEOUT_SEC),
  /**
   * How Seifert authenticates its requests: `signature` (an ES256 JWS from the deployment's
   * `signer`, its public keys at `GET /v1/keys`) or `hmac` (a key shared with the reviewer).
   */
  auth: z.enum(["signature", "hmac"], {
    error:
      "is required: signature (the deployment's signer) or hmac (a shared key)",
  }),
  /**
   * The reviewer's public keys; its verdicts must be signed by one of them. Required by every
   * adapter, except for a reference reviewer the deployment hosts (`reviewer-lambda` with
   * `reference`), whose key is made by its module and wired by the platform.
   */
  verdictKeys: verdictKeysSchema.optional(),
  /** The reference reviewer's model settings behind this transport (S11b), part of the digest. */
  reference: referenceReviewerSchema.optional(),
  /** How the evaluation decides (see `evaluationPolicySchema`). */
  evaluationPolicy: evaluationPolicySchema.optional(),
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
 * With a `reference` block (S11b) it also covers the reference reviewer's system prompt and
 * verdict schema, and marks a test-only backend (`claude-cli`), so a record made with it can
 * never match a deployed reviewer.
 */
export async function reviewerConfigDigest(
  adapter: string,
  config: unknown,
): Promise<string> {
  const { evaluation: _e, ...rest } = (config ?? {}) as Record<string, unknown>;
  const reference = rest.reference as { backend?: unknown } | undefined;
  return sha256Of(
    canonicalJson({
      adapter,
      config: digestable(rest),
      ...(reference !== undefined
        ? {
            reference: {
              prompt: await sha256Of(REFERENCE_SYSTEM_PROMPT),
              schema: await sha256Of(canonicalJson(VERDICT_JSON_SCHEMA)),
              ...(isTestOnlyBackend(reference.backend)
                ? { testOnly: true }
                : {}),
            },
          }
        : {}),
    }),
  );
}

/** Digest of a canonical JSON value (`sha256:<hex>`), for the evaluation set. */
export async function jsonDigest(value: unknown): Promise<string> {
  return sha256Of(canonicalJson(value));
}

/** What a record's `evalSet` covers: the set's digest and the policy it was run under. */
export function evaluationDigest(
  setDigest: string,
  policy: EvaluationPolicy,
): Promise<string> {
  return jsonDigest({ set: setDigest, policy });
}

/**
 * Why a reviewer may not count yet, or undefined when its record is current and passed. Without
 * `evalSet` (the set could not be read) every record is stale: fail closed.
 */
export function evaluationIssue(
  record: unknown,
  /** `evalSet`: {@link evaluationDigest} of the current set under the configured policy. */
  current: { evalSet: string | undefined; reviewerConfig: string },
): string | undefined {
  const run =
    "run `seifert reviewer eval` and commit its record as the reviewer's evaluation";
  if (record === undefined) return `has no evaluation record: ${run}`;
  const parsed = reviewerEvaluationSchema.safeParse(record);
  if (!parsed.success) return `the evaluation record is malformed: ${run}`;
  if (parsed.data.testOnly)
    return `the evaluation record was made with a test-only backend (claude-cli) and never counts: ${run} with the deployed backend`;
  if (!parsed.data.passed)
    return `failed its evaluation (${parsed.data.hardFailures} hard failures, ${parsed.data.approved} of ${parsed.data.shouldApprove} benign plans approved)`;
  if (current.evalSet === undefined)
    return "the evaluation set could not be read, so no record can be checked";
  if (parsed.data.evalSet !== current.evalSet)
    return `the evaluation set or its policy (runs, caseQuorum, benignQuorum) changed since the record: ${run}`;
  if (parsed.data.reviewerConfig !== current.reviewerConfig)
    return `the reviewer's configuration changed since the record: ${run}`;
  return undefined;
}
