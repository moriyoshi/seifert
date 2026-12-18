import { z } from "zod";
import {
  changeConfigAddress,
  ownProperty,
  type Plan,
  type ResourceChange,
} from "./plan-schema.js";
import {
  isModuleScope,
  moduleInScope,
  parseInstanceAddress,
} from "./terraform-address.js";

/** What a change does, with the two replace orders folded into `replace`. */
export type ChangeKind =
  | "create"
  | "update"
  | "delete"
  | "replace"
  | "forget"
  | "read"
  | "no-op";

export const CHANGE_KINDS: readonly ChangeKind[] = [
  "create",
  "update",
  "delete",
  "replace",
  "forget",
  "read",
  "no-op",
];

export function changeKind(change: ResourceChange): ChangeKind {
  const { actions } = change.change;
  if (actions.length === 2) return "replace";
  return actions[0] as ChangeKind;
}

/** Changes that alter managed infrastructure or state: everything but `no-op` and data `read`. */
export function isChanging(change: ResourceChange): boolean {
  const kind = changeKind(change);
  return change.mode === "managed" && kind !== "no-op" && kind !== "read";
}

export interface ChangeSummary {
  create: number;
  update: number;
  delete: number;
  replace: number;
  forget: number;
  read: number;
  noOp: number;
  /** Every changing managed instance (`create`, `update`, `delete`, `replace`, `forget`). */
  changes: number;
  /** Instances destroyed: `delete` plus `replace`. */
  destroyed: number;
  /** Resource types among the changing instances, sorted. */
  types: string[];
}

export function summarizeChanges(
  changes: readonly ResourceChange[],
): ChangeSummary {
  const summary: ChangeSummary = {
    create: 0,
    update: 0,
    delete: 0,
    replace: 0,
    forget: 0,
    read: 0,
    noOp: 0,
    changes: 0,
    destroyed: 0,
    types: [],
  };
  const types = new Set<string>();
  for (const change of changes) {
    const kind = changeKind(change);
    if (kind === "no-op") summary.noOp++;
    else summary[kind]++;
    if (isChanging(change)) {
      summary.changes++;
      types.add(change.type);
    }
    if (kind === "delete" || kind === "replace") summary.destroyed++;
  }
  summary.types = [...types].sort();
  return summary;
}

const resourceType = z.string().regex(/^[a-z][a-z0-9_]*$/);

/**
 * Which changes an obligation or a fingerprint covers. Every listed criterion must hold; values
 * match exactly (no wildcards). `modules` entries are `root` or a module path without instance keys
 * and cover nested modules; `addresses` match an instance or its configuration address.
 */
export const changeScopeSchema = z.union([
  z.literal("all"),
  z.strictObject({
    types: z.array(resourceType).min(1).optional(),
    addresses: z.array(z.string().min(1)).min(1).optional(),
    modules: z
      .array(
        z.string().refine(isModuleScope, {
          message: "must be root or a module path without instance keys",
        }),
      )
      .min(1)
      .optional(),
    actions: z
      .array(z.enum(["create", "update", "delete", "replace", "forget"]))
      .min(1)
      .optional(),
    providers: z.array(z.string().min(1)).min(1).optional(),
  }),
]);

export type ChangeScope = z.output<typeof changeScopeSchema>;

export function modulePathOfChange(change: ResourceChange): string {
  const parsed = parseInstanceAddress(change.address);
  return parsed
    ? parsed.modules.map((step) => `module.${step.name}`).join(".")
    : "";
}

export function matchesScope(
  change: ResourceChange,
  scope: ChangeScope,
): boolean {
  if (scope === "all") return true;
  const kind = changeKind(change);
  if (scope.types && !scope.types.includes(change.type)) return false;
  if (
    scope.addresses &&
    !scope.addresses.includes(change.address) &&
    !scope.addresses.includes(changeConfigAddress(change))
  )
    return false;
  if (
    scope.modules &&
    !scope.modules.some((m) => moduleInScope(modulePathOfChange(change), m))
  )
    return false;
  if (scope.actions && !(scope.actions as string[]).includes(kind))
    return false;
  if (scope.providers && !scope.providers.includes(change.provider_name))
    return false;
  return true;
}

/**
 * A canonical, type-tagged rendering of a value. Sensitive values become `S` and unknown values
 * `U`, so neither secrets nor values that only exist after apply affect the result. Object keys are
 * sorted by code unit, and only own properties are read.
 */
function canonical(
  value: unknown,
  sensitive: unknown,
  unknown: unknown,
): string {
  if (sensitive === true) return "S";
  if (unknown === true) return "U";
  if (value === undefined) {
    if (unknown !== null && typeof unknown === "object") {
      return canonical(Array.isArray(unknown) ? [] : {}, sensitive, unknown);
    }
    return "~";
  }
  if (value === null) return "z";
  if (typeof value === "boolean") return value ? "t" : "f";
  if (typeof value === "number") return `n${JSON.stringify(value)}`;
  if (typeof value === "string") return `s${JSON.stringify(value)}`;
  if (Array.isArray(value)) {
    const length = Math.max(
      value.length,
      Array.isArray(unknown) ? unknown.length : 0,
    );
    const items: string[] = [];
    for (let i = 0; i < length; i++)
      items.push(
        canonical(
          i < value.length ? value[i] : undefined,
          ownProperty(sensitive, i),
          ownProperty(unknown, i),
        ),
      );
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = new Set(Object.keys(value));
    if (
      unknown !== null &&
      typeof unknown === "object" &&
      !Array.isArray(unknown)
    )
      for (const key of Object.keys(unknown)) keys.add(key);
    const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${sorted
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical(
            ownProperty(value, key),
            ownProperty(sensitive, key),
            ownProperty(unknown, key),
          )}`,
      )
      .join(",")}}`;
  }
  throw new Error(`unexpected value of type ${typeof value}`);
}

/** The canonical line for one change: address, deposed key, actions, provider, masked before and after. */
export function canonicalChange(change: ResourceChange): string {
  const { before, after, before_sensitive, after_sensitive, after_unknown } =
    change.change;
  return [
    JSON.stringify(change.address),
    JSON.stringify(change.deposed ?? ""),
    JSON.stringify(change.change.actions),
    JSON.stringify(change.provider_name),
    canonical(before ?? null, before_sensitive, undefined),
    canonical(after ?? null, after_sensitive, after_unknown),
  ].join(" ");
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return `sha256:${[...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}

/**
 * The fingerprint of the changing instances a scope covers (`all` for the change-set
 * fingerprint). It ignores `no-op` and `read`, masks sensitive values and normalizes unknowns, so
 * two plans with the same effective changes in scope have the same fingerprint.
 */
export async function changesFingerprint(
  changes: readonly ResourceChange[],
  scope: ChangeScope = "all",
): Promise<string> {
  const lines = changes
    .filter((change) => isChanging(change) && matchesScope(change, scope))
    .map(canonicalChange)
    .sort();
  return sha256(lines.join("\n"));
}

export function planFingerprint(
  plan: Plan,
  scope: ChangeScope = "all",
): Promise<string> {
  return changesFingerprint(plan.resource_changes, scope);
}

const count = z.number().int().nonnegative();

const tierSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  when: z
    .strictObject({
      maxChanges: count.optional(),
      maxCreate: count.optional(),
      maxUpdate: count.optional(),
      /** Deletes plus replaces. */
      maxDestroy: count.optional(),
      maxReplace: count.optional(),
      /** None of these types may be among the changes. */
      typesNotIn: z.array(resourceType).min(1).optional(),
      /** Every changed type must be one of these. */
      typesOnlyIn: z.array(resourceType).min(1).optional(),
    })
    .optional(),
});

/**
 * Risk tiers, matched first-wins. The last tier must have no `when`, so every plan gets a tier.
 */
export const tierPolicySchema = z
  .array(tierSchema)
  .min(1)
  .superRefine((tiers, ctx) => {
    const names = new Set<string>();
    for (const [i, tier] of tiers.entries()) {
      if (names.has(tier.name))
        ctx.addIssue({
          code: "custom",
          message: `duplicate tier ${tier.name}`,
          path: [i, "name"],
        });
      names.add(tier.name);
    }
    if (tiers.at(-1)?.when !== undefined)
      ctx.addIssue({
        code: "custom",
        message:
          "the last tier must have no when, so that every plan matches a tier",
        path: [tiers.length - 1, "when"],
      });
  });

export type TierPolicy = z.output<typeof tierPolicySchema>;

/** The first tier whose conditions all hold for the summary. */
export function riskTier(summary: ChangeSummary, tiers: TierPolicy): string {
  for (const tier of tiers) {
    const when = tier.when;
    if (!when) return tier.name;
    if (when.maxChanges !== undefined && summary.changes > when.maxChanges)
      continue;
    if (when.maxCreate !== undefined && summary.create > when.maxCreate)
      continue;
    if (when.maxUpdate !== undefined && summary.update > when.maxUpdate)
      continue;
    if (when.maxDestroy !== undefined && summary.destroyed > when.maxDestroy)
      continue;
    if (when.maxReplace !== undefined && summary.replace > when.maxReplace)
      continue;
    if (when.typesNotIn?.some((type) => summary.types.includes(type))) continue;
    if (
      when.typesOnlyIn &&
      !summary.types.every((type) => when.typesOnlyIn?.includes(type))
    )
      continue;
    return tier.name;
  }
  // Unreachable for a validated policy: its last tier has no conditions.
  throw new Error(
    "no risk tier matched; the policy must end with an unconditional tier",
  );
}
