/**
 * Principals (ARCHITECTURE.md, "Principals"): the canonical identity behind a verified token or
 * proxy assertion, its actor type from the deployment's `actors` rules, and the per-source rule
 * that derives its `canonicalId`. Everything here is a pure function of verified claims.
 */
import {
  type ClaimConditions,
  type ClaimPath,
  claimAt,
  conditionsMatch,
} from "./claims.js";

export const ACTORS = ["human", "ai", "workload", "unknown"] as const;
export type Actor = (typeof ACTORS)[number];
export const PRINCIPAL_KINDS = ["oidc", "proxy", "seifert"] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

/** Who a request acts as. Audit records keep both `canonicalId` and the raw `claims`. */
export interface Principal {
  /** `oidc` for an external or CI issuer, `seifert` for a Seifert-signed JWT, `proxy` for a proxy. */
  kind: PrincipalKind;
  /** The verifying issuer's exact `issuer`, or `proxy:<preset>` for a proxy assertion. */
  issuer: string;
  /** The `sub` claim; for a proxy assertion without one, the canonical ID. */
  subject: string;
  /** Stable across channels: the same person through the CLI and the proxy gets the same one. */
  canonicalId: string;
  /** From the `actors` rules only; never from the principal's own claims. */
  actor: Actor;
  /** The verified claims, frozen, with any claims a directory resolver added. */
  claims: Readonly<Record<string, unknown>>;
  /** The claims a directory resolver added to (S10), so audit records tell them from asserted ones. */
  resolvedClaims?: readonly string[];
}

/** `<namespace>:<id>`: a lowercase namespace and a printable identifier without spaces. */
export const CANONICAL_ID = /^[a-z][a-z0-9-]{0,31}:[^\s\p{Cc}]{1,512}$/u;
/** A canonical ID prefix: a namespace and an optional fixed path, e.g. `gha:repo/`. */
export const CANONICAL_ID_PREFIX =
  /^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9._~/:-]{0,64}$/;
/** Namespace of the email rule; a claim rule may not produce it. */
export const EMAIL_NAMESPACE = "email:";
/**
 * Namespace of the deployment's managed reviewers (S11a, `reviewer.ts`): only the workflow records
 * decisions as them, so no token's canonical ID may be in it.
 */
export const RESERVED_REVIEWER_NAMESPACE = "reviewer:";
const EMAIL = /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+$/u;
const MAX_EMAIL_LENGTH = 320;
const MAX_CLAIM_ID_LENGTH = 256;

/**
 * How a source derives `canonicalId`:
 * - `email`: `email:<address>`, the address NFC-normalized and lowercased. The address is read
 *   from `claim` (default `email`) and must be verified: the claim at `verified` (default
 *   `email_verified`) is `true`, or the source only asserts verified addresses
 *   (`assumeEmailVerified`). This is the rule that joins the CLI and the proxy.
 * - `claim`: `<prefix><value>` for a non-empty string or a safe integer claim, e.g.
 *   `gha:repo/<repository_id>`. Without `prefix` (the `seifert` preset only) the value must
 *   itself be a canonical ID.
 * A missing or unusable claim fails authentication; nothing falls back to `sub`.
 */
export type CanonicalIdRule =
  | { type: "email"; claim?: ClaimPath; verified?: ClaimPath }
  | { type: "claim"; claim: ClaimPath; prefix?: string };

/** The canonical ID for verified claims, or undefined when the rule's claims are missing or unusable. */
export function canonicalIdOf(
  rule: CanonicalIdRule,
  claims: Readonly<Record<string, unknown>>,
  emailTrusted: boolean,
): string | undefined {
  if (rule.type === "email") {
    const address = claimAt(claims, rule.claim ?? "email");
    const verified = claimAt(claims, rule.verified ?? "email_verified");
    if (verified !== true && !emailTrusted) return undefined;
    if (typeof address !== "string") return undefined;
    const normalized = address.normalize("NFC").toLowerCase();
    if (normalized.length > MAX_EMAIL_LENGTH || !EMAIL.test(normalized))
      return undefined;
    return `${EMAIL_NAMESPACE}${normalized}`;
  }
  const raw = claimAt(claims, rule.claim);
  const value =
    typeof raw === "string"
      ? raw
      : typeof raw === "number" && Number.isSafeInteger(raw)
        ? String(raw)
        : undefined;
  if (!value || value.length > MAX_CLAIM_ID_LENGTH) return undefined;
  const id = `${rule.prefix ?? ""}${value}`;
  if (id.startsWith(RESERVED_REVIEWER_NAMESPACE)) return undefined;
  return CANONICAL_ID.test(id) ? id : undefined;
}

/** One `actors` rule: grant-style conditions and the actor type they assign. */
export interface ActorRule extends ClaimConditions {
  actor: Actor;
}
/**
 * The actor type for verified claims: the first rule whose conditions hold, in list order;
 * `unknown` when none does. The claims are only ever matched against configured conditions, so a
 * principal cannot declare its own actor type.
 */
export function actorOf(
  rules: readonly ActorRule[],
  claims: Readonly<Record<string, unknown>>,
  emailTrusted: boolean,
): Actor {
  for (const rule of rules)
    if (conditionsMatch(rule, claims, emailTrusted)) return rule.actor;
  return "unknown";
}
