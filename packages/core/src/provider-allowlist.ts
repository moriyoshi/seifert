import { z } from "zod";
import type { LockedProvider } from "./lock-file.js";
import { PROVIDER_SOURCE } from "./lock-file.js";
import type { Plan } from "./plan-schema.js";
import {
  parseConstraints,
  parseVersion,
  satisfiesConstraints,
  type VersionConstraint,
} from "./terraform-version.js";

/** Always allowed: `terraform_data` and `terraform_remote_state`. Never in a lock file. */
export const BUILTIN_TERRAFORM_PROVIDER = "terraform.io/builtin/terraform";

/** Providers that can read local files: allowed only together with a required obligation. */
export const SECURITY_SENSITIVE_PROVIDERS: readonly string[] = [
  "registry.terraform.io/hashicorp/local",
];

/**
 * Provider types refused on every stack, with no exception (decided 2026-12-25): `external` runs
 * any program in the image during `plan` (the runner's `node` included), and `http` sends requests
 * with headers of the configuration's choice, so either could call the runner's loopback
 * credentials endpoint with the authorization token Terraform can read from its own environment,
 * or the ECS task role's credentials endpoint.
 */
export const DENIED_PROVIDER_TYPES: readonly string[] = ["http", "external"];

/**
 * The namespaces that publish {@link DENIED_PROVIDER_TYPES} under those names: HashiCorp's own,
 * OpenTofu's fork of them, and the legacy `-` namespace of pre-0.13 configurations. The host is
 * not looked at, so a mirror or another registry serving them under the same namespace and type
 * (`registry.opentofu.org/hashicorp/http`, a private registry's copy) is refused too. The same
 * capability published under another namespace cannot be enumerated: the allow-list is exact, so
 * such a provider is refused unless a stack lists it by its full source.
 */
export const DENIED_PROVIDER_NAMESPACES: readonly string[] = [
  "hashicorp",
  "opentofu",
  "-",
];

/** Whether a provider source address is refused on every stack (see {@link DENIED_PROVIDER_TYPES}). */
export function isDeniedProvider(source: string): boolean {
  const parts = source.toLowerCase().split("/");
  if (parts.length !== 3) return false;
  const [, namespace, type] = parts as [string, string, string];
  return (
    DENIED_PROVIDER_NAMESPACES.includes(namespace) &&
    DENIED_PROVIDER_TYPES.includes(type)
  );
}

function deniedMessage(source: string): string {
  return `provider ${source} is refused on every stack: it can send requests or run programs during plan, which could reach the runner's credentials endpoints`;
}

export const providerAllowEntrySchema = z.strictObject({
  /** The full source address, exactly as the lock file writes it. */
  source: z.string().regex(PROVIDER_SOURCE, {
    message:
      "must be a full lowercase source address such as registry.terraform.io/hashicorp/aws",
  }),
  /** A version constraint the locked version must satisfy. */
  versions: z
    .string()
    .refine((text) => !("error" in parseConstraints(text)), {
      message: "must be a valid version constraint",
    })
    .optional(),
  /** The approval obligation required whenever this provider is used. */
  requireObligation: z.string().min(1).optional(),
});

export type ProviderAllowEntry = z.output<typeof providerAllowEntrySchema>;

/** The deployment default: every other provider has to be added by the stack. */
export const DEFAULT_PROVIDER_ALLOW_LIST: readonly ProviderAllowEntry[] = [
  "registry.terraform.io/hashicorp/aws",
  "registry.terraform.io/hashicorp/random",
  "registry.terraform.io/hashicorp/time",
  "registry.terraform.io/hashicorp/tls",
].map((source) => ({ source }));

export interface ProviderIssue {
  path: string;
  message: string;
}

/**
 * The entries of an allow-list that name a refused provider ({@link isDeniedProvider}). The
 * registry refuses them, the image build refuses them in the deployment's union, and the runner
 * refuses a job whose recorded allow-list still has one.
 */
export function deniedProviderEntries(
  entries: readonly ProviderAllowEntry[],
  path = "providers.allow",
): ProviderIssue[] {
  return entries.flatMap((entry, i) =>
    isDeniedProvider(entry.source)
      ? [{ path: `${path}[${i}].source`, message: deniedMessage(entry.source) }]
      : [],
  );
}

/**
 * Validate a stack's additions. Security-sensitive providers must name a required obligation, and
 * when the stack's obligation ids are known, the obligation must exist.
 */
export function validateProviderAllowList(
  entries: readonly ProviderAllowEntry[],
  knownObligations?: ReadonlySet<string>,
  path = "providers.allow",
): ProviderIssue[] {
  const issues: ProviderIssue[] = deniedProviderEntries(entries, path);
  const seen = new Set<string>();
  for (const [i, entry] of entries.entries()) {
    if (seen.has(entry.source))
      issues.push({
        path: `${path}[${i}].source`,
        message: `duplicate provider ${entry.source}`,
      });
    seen.add(entry.source);
    if (isDeniedProvider(entry.source)) continue;
    if (
      SECURITY_SENSITIVE_PROVIDERS.includes(entry.source) &&
      entry.requireObligation === undefined
    )
      issues.push({
        path: `${path}[${i}].requireObligation`,
        message: `${entry.source} can read local files; allowing it requires an obligation`,
      });
    if (
      entry.requireObligation !== undefined &&
      knownObligations &&
      !knownObligations.has(entry.requireObligation)
    )
      issues.push({
        path: `${path}[${i}].requireObligation`,
        message: `unknown obligation ${entry.requireObligation}`,
      });
  }
  return issues;
}

interface EffectiveEntry extends ProviderAllowEntry {
  constraints?: VersionConstraint[];
}

/**
 * The effective allow-list: the defaults, with a stack entry replacing a default of the same source.
 * An entry for a refused provider gives it nothing: every check refuses it before looking here.
 */
export function effectiveAllowList(
  stackEntries: readonly ProviderAllowEntry[],
  defaults: readonly ProviderAllowEntry[] = DEFAULT_PROVIDER_ALLOW_LIST,
): Map<string, EffectiveEntry> {
  const list = new Map<string, EffectiveEntry>();
  for (const entry of [...defaults, ...stackEntries]) {
    const parsed = entry.versions
      ? parseConstraints(entry.versions)
      : undefined;
    if (parsed && "error" in parsed)
      throw new Error(
        `invalid allow-list constraint for ${entry.source}: ${parsed.error}`,
      );
    list.set(
      entry.source,
      parsed ? { ...entry, constraints: parsed } : { ...entry },
    );
  }
  return list;
}

function checkProvider(
  source: string,
  version: string | undefined,
  allow: ReadonlyMap<string, EffectiveEntry>,
  path: string,
): ProviderIssue | undefined {
  if (source === BUILTIN_TERRAFORM_PROVIDER) return undefined;
  // Checked before the allow-list, so no entry can let one through (defense in depth).
  if (isDeniedProvider(source)) return { path, message: deniedMessage(source) };
  const entry = allow.get(source);
  if (!entry)
    return {
      path,
      message: `provider ${source} is not on the stack's allow-list`,
    };
  if (version === undefined || !entry.constraints) return undefined;
  const parsed = parseVersion(version);
  if (!parsed)
    return {
      path,
      message: `provider ${source} has an unreadable version ${JSON.stringify(version)}`,
    };
  if (!satisfiesConstraints(parsed, entry.constraints))
    return {
      path,
      message: `provider ${source} ${version} is outside the allowed versions ${entry.versions}`,
    };
  return undefined;
}

/** Check the providers of a parsed lock file. Any issue means the job is refused before `init`. */
export function checkLockedProviders(
  locked: readonly LockedProvider[],
  allow: ReadonlyMap<string, EffectiveEntry>,
): ProviderIssue[] {
  return locked.flatMap((provider, i) => {
    const issue = checkProvider(
      provider.source,
      provider.version,
      allow,
      `lockFile.providers[${i}]`,
    );
    return issue ? [issue] : [];
  });
}

/**
 * Check the providers Terraform selected after `init` (`terraform version -json`'s
 * `provider_selections`, source to version).
 */
export function checkSelectedProviders(
  selections: ReadonlyMap<string, string>,
  allow: ReadonlyMap<string, EffectiveEntry>,
): ProviderIssue[] {
  return [...selections].flatMap(([source, version]) => {
    const issue = checkProvider(
      source,
      version,
      allow,
      `providerSelections[${JSON.stringify(source)}]`,
    );
    return issue ? [issue] : [];
  });
}

/** Check every provider a plan's changes use (defense in depth after the lock-file check). */
export function checkPlanProviders(
  plan: Plan,
  allow: ReadonlyMap<string, EffectiveEntry>,
): ProviderIssue[] {
  const sources = new Set(plan.resource_changes.map((c) => c.provider_name));
  return [...sources].sort().flatMap((source) => {
    const issue = checkProvider(
      source,
      undefined,
      allow,
      "plan.resource_changes",
    );
    return issue ? [issue] : [];
  });
}

/** The obligations required by the allowed providers a lock file actually uses. */
export function providerObligations(
  locked: readonly LockedProvider[],
  allow: ReadonlyMap<string, EffectiveEntry>,
): string[] {
  const out = new Set<string>();
  for (const provider of locked) {
    const required = allow.get(provider.source)?.requireObligation;
    if (required) out.add(required);
  }
  return [...out].sort();
}
