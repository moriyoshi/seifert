/**
 * The directory resolver port (ARCHITECTURE.md, "Principals": groups may be missing from proxy
 * assertions; an optional directory resolver adds them, and the audit log records which claims
 * were resolved rather than asserted). The authenticator calls it once per request, after the
 * canonical ID is derived and before grants and actors are matched, so a resolved group can
 * satisfy a grant or an actor rule exactly as an asserted one would.
 *
 * Resolution only adds: values are appended to the claim (an asserted string becomes a list with
 * it), never removed or replaced, so a resolver cannot take away what the source asserted.
 * Which identity provider serves human identities is an open question (ARCHITECTURE.md, "Open
 * questions"); this module has the port and a static resolver. TODO(Later): Google Directory,
 * Okta and Entra Graph adapters with a short cache.
 */
import type { DirectorySettings } from "./auth-settings.js";

export interface DirectoryLookup {
  canonicalId: string;
  /** The verified claims (read only). */
  claims: Readonly<Record<string, unknown>>;
}
/** Claims to add, by top-level claim name, each a list of values. */
export type ResolvedClaims = Record<string, string[]>;

export interface DirectoryResolver {
  /** The claims to add for this principal, or none. A failure fails authentication (closed). */
  resolve(lookup: DirectoryLookup): Promise<ResolvedClaims>;
}

/** The `static` resolver: a fixed map from canonical ID to the values of one claim. */
export function staticDirectory(
  settings: DirectorySettings,
): DirectoryResolver {
  const members = new Map(Object.entries(settings.members));
  return {
    async resolve({ canonicalId }) {
      const values = members.get(canonicalId);
      return values?.length ? { [settings.claim]: [...values] } : {};
    },
  };
}

const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Merge resolved claims into verified ones: each resolved value is appended to the claim when it
 * is not there yet. Returns the merged claims and the names of the claims that gained a value.
 */
export function mergeResolvedClaims(
  claims: Readonly<Record<string, unknown>>,
  resolved: ResolvedClaims,
): { claims: Record<string, unknown>; resolved: string[] } {
  const merged: Record<string, unknown> = { ...claims };
  const names: string[] = [];
  for (const [name, values] of Object.entries(resolved)) {
    if (RESERVED.has(name) || !Array.isArray(values)) continue;
    const current = merged[name];
    const list: unknown[] =
      current === undefined
        ? []
        : Array.isArray(current)
          ? [...current]
          : [current];
    let added = false;
    for (const value of values)
      if (typeof value === "string" && !list.includes(value)) {
        list.push(value);
        added = true;
      }
    if (added) {
      merged[name] = list;
      names.push(name);
    }
  }
  return { claims: merged, resolved: names.sort() };
}
