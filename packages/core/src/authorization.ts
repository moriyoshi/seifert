/**
 * Seifert's scopes, their implications and the per-stack authorization decision (ARCHITECTURE.md,
 * "Authorization"). Grants are matched once, when a credential is verified, into `StackAccess`
 * entries; deciding a request is then a pure function of that access, a stack and a scope.
 */
import type { GrantSetting } from "./auth-settings.js";
import { claimAt, conditionsMatch } from "./claims.js";

/** Every scope the API checks. Grants naming anything else are rejected. */
export const SCOPES = [
  "stack:read",
  "plan:create",
  "apply:create",
  "plan:review",
  "plan:approve",
  "credentials:supply",
  "job:cancel",
  "stack:unlock",
  "stack:admin",
] as const;
export type Scope = (typeof SCOPES)[number];
/**
 * The one implication table: a scope on the left also satisfies each scope on the right, and
 * implication is transitive (`plan:approve` reaches `stack:read` through `plan:review`).
 * `credentials:supply` implies nothing; `stack:unlock` and `stack:admin` are never implied (they
 * appear on neither side).
 */
export const SCOPE_IMPLICATIONS: Readonly<
  Partial<Record<Scope, readonly Scope[]>>
> = {
  "plan:create": ["stack:read"],
  "apply:create": ["stack:read"],
  "plan:review": ["stack:read"],
  "plan:approve": ["plan:review"],
  "job:cancel": ["stack:read"],
};
/** Scopes that only an explicit grant can give. */
export const NEVER_IMPLIED_SCOPES: readonly Scope[] = [
  "stack:unlock",
  "stack:admin",
];

/** `held` and everything it implies, transitively. Unknown strings imply nothing. */
export function impliedScopes(held: readonly string[]): Set<Scope> {
  const out = new Set<Scope>();
  const work = held.filter((s): s is Scope =>
    (SCOPES as readonly string[]).includes(s),
  );
  while (work.length) {
    const scope = work.pop() as Scope;
    if (out.has(scope)) continue;
    out.add(scope);
    work.push(...(SCOPE_IMPLICATIONS[scope] ?? []));
  }
  return out;
}
/** True when `held` contains `needed` itself or a scope that implies it. */
export function scopeSatisfied(
  held: readonly string[],
  needed: Scope,
): boolean {
  return impliedScopes(held).has(needed);
}

/** The reserved `stacks` entry meaning every stack. */
export const ALL_STACKS = "*all";
/**
 * Shape of a stack name in grants. TODO(S4): keep in step with the stack registry's own rule
 * once the registry schema exists.
 */
export const STACK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** What one matching grant allows: these scopes (and their implications) on these stacks. */
export interface StackAccess {
  stacks: readonly string[];
  scopes: readonly Scope[];
}
/** The access of every grant whose conditions hold for verified claims (grants are unioned). */
export function accessFor(
  grants: readonly GrantSetting[],
  claims: Readonly<Record<string, unknown>>,
  emailTrusted: boolean,
): StackAccess[] {
  return grants
    .filter((grant) => conditionsMatch(grant, claims, emailTrusted))
    .map((grant) => ({ stacks: grant.stacks, scopes: grant.scopes }));
}
/**
 * Whether access allows `scope` on `stack`. A grant counts only for the stacks it names (exactly)
 * or for every stack with `*all`; scopes of different grants are not combined across stacks.
 * TODO(S7): separation of duties and per-obligation eligibility are decided by the approvals
 * evaluator, on top of this check.
 */
export function authorize(
  access: readonly StackAccess[],
  stack: string,
  scope: Scope,
): boolean {
  const held = access
    .filter(
      (entry) =>
        entry.stacks.includes(ALL_STACKS) || entry.stacks.includes(stack),
    )
    .flatMap((entry) => entry.scopes);
  return scopeSatisfied(held, scope);
}
/** The stacks a principal may act on with `scope`: `"*all"` or a sorted list of names. */
export function stacksAllowing(
  access: readonly StackAccess[],
  scope: Scope,
): typeof ALL_STACKS | string[] {
  const relevant = access.filter((entry) =>
    scopeSatisfied(entry.scopes, scope),
  );
  if (relevant.some((entry) => entry.stacks.includes(ALL_STACKS)))
    return ALL_STACKS;
  return [...new Set(relevant.flatMap((entry) => entry.stacks))].sort();
}

/**
 * `requireSourceShaClaim`: with the stack setting on, the pinned commit SHA of an apply must equal
 * the token's `sha` claim (GitHub Actions), so a workflow can only apply the commit it runs on.
 * A missing or non-string claim fails. SHAs compare case-insensitively (both are hex).
 * TODO(S6): the API calls this when it accepts an apply; the stack setting lives in the registry.
 */
export function sourceShaAllowed(options: {
  requireSourceShaClaim: boolean;
  pinnedSha: string;
  claims: Readonly<Record<string, unknown>>;
}): boolean {
  if (!options.requireSourceShaClaim) return true;
  const sha = claimAt(options.claims, "sha");
  return (
    typeof sha === "string" &&
    /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(sha) &&
    sha.toLowerCase() === options.pinnedSha.toLowerCase()
  );
}
