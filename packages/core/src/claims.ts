// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/auth-settings.ts
// (claim paths and grant matching) at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
/**
 * Exact, type-strict claim matching shared by grants, `actors` rules and (S7) obligation
 * eligibility. There are no wildcards and no partial matches.
 */

/**
 * A claim to read. A plain string is one top-level claim, matched by its exact key (so
 * `kubernetes.io` is the single key of that name, never a path). A non-empty array is a path
 * into nested objects: `["kubernetes.io", "namespace"]`. There is no dotted or escaped syntax.
 */
export type ClaimPath = string | string[];
/** A value a claim can be compared with. The comparison is type-strict: "true" is not true. */
export type ClaimValue = string | number | boolean;
export interface ClaimMatch {
  claim: ClaimPath;
  /** Matches when the claim equals it or is an array containing it. No wildcards. */
  value: ClaimValue;
}
/** Conditions of a grant or an `actors` rule: its own claim/value (if any) and all of `all`. */
export interface ClaimConditions {
  claim?: ClaimPath;
  value?: ClaimValue;
  all?: ClaimMatch[];
}
/** Bounds of a grant's `all` list and of a nested claim path. */
export const MAX_GRANT_CONDITIONS = 10;
export const MAX_CLAIM_PATH_DEPTH = 5;
/** Path segments that name object machinery rather than data; refused in configuration. */
export const RESERVED_CLAIM_SEGMENTS: readonly string[] = [
  "__proto__",
  "constructor",
  "prototype",
];

/** The claim a path selects, or undefined when any step is missing or not an object. */
export function claimAt(
  claims: Readonly<Record<string, unknown>>,
  path: ClaimPath,
): unknown {
  const segments = typeof path === "string" ? [path] : path;
  let current: unknown = claims;
  for (const seg of segments) {
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current) ||
      !Object.hasOwn(current, seg)
    )
      return undefined;
    current = (current as Record<string, unknown>)[seg];
  }
  return current;
}
function claimMatch(
  claims: Readonly<Record<string, unknown>>,
  path: ClaimPath,
  want: ClaimValue,
  emailTrusted: boolean,
): boolean {
  const value = claimAt(claims, path);
  const single =
    typeof path === "string" ? path : path.length === 1 ? path[0] : undefined;
  if (single === "email") {
    // An email is compared case-insensitively and only when verified (or the source is trusted).
    if (claims.email_verified !== true && !emailTrusted) return false;
    return typeof want === "string" && typeof value === "string"
      ? value.toLowerCase() === want.toLowerCase()
      : false;
  }
  return Array.isArray(value) ? value.includes(want) : value === want;
}
/**
 * Whether conditions all hold for verified claims (stacks, scopes and actors are not looked at).
 * `emailTrusted` is true for a source that only asserts verified email addresses.
 */
export function conditionsMatch(
  conditions: ClaimConditions,
  claims: Readonly<Record<string, unknown>>,
  emailTrusted: boolean,
): boolean {
  if (
    conditions.claim !== undefined &&
    conditions.value !== undefined &&
    !claimMatch(claims, conditions.claim, conditions.value, emailTrusted)
  )
    return false;
  for (const c of conditions.all ?? [])
    if (!claimMatch(claims, c.claim, c.value, emailTrusted)) return false;
  // Conditions that name nothing never match (validation refuses them; this is the backstop).
  return conditions.claim !== undefined || (conditions.all?.length ?? 0) > 0;
}
