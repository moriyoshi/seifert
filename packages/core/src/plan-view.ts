/**
 * The plan viewer's change list (S10, ARCHITECTURE.md "Dashboard": changes grouped by module and
 * by obligation, sensitive values masked). A pure function of the plan JSON and the plan
 * record's `obligationChanges`: every value Terraform marks sensitive (`before_sensitive`,
 * `after_sensitive`, at any depth) is replaced by {@link SENSITIVE}, values known only after
 * apply (`after_unknown`) by {@link UNKNOWN}, and long strings are cut, so a view never carries a
 * sensitive value and stays small enough for a Lambda response behind an ALB.
 */
import { changeKind, isChanging, modulePathOfChange } from "./plan-analysis.js";
import type { Plan, ResourceChange } from "./plan-schema.js";
import type { JsonValue } from "./store.js";

export const SENSITIVE = "(sensitive value)";
export const UNKNOWN = "(known after apply)";
/** Strings longer than this many characters are cut (a policy document, user data). */
export const MAX_VIEW_STRING = 2048;
const MAX_DEPTH = 32;

export interface ChangeView {
  address: string;
  /** `module.a.module.b`, or empty for the root module. */
  module: string;
  mode: "managed" | "data";
  type: string;
  name: string;
  provider: string;
  /** `create`, `update`, `delete`, `replace`, `forget`, `read` or `no-op`. */
  kind: string;
  actions: string[];
  actionReason?: string;
  before: JsonValue;
  after: JsonValue;
  /** The obligations whose scope matched this change (from the plan record). */
  obligations: string[];
}

function own(value: unknown, key: string | number): unknown {
  if (value === null || typeof value !== "object") return undefined;
  return Object.hasOwn(value, key)
    ? (value as Record<string | number, unknown>)[key]
    : undefined;
}

/**
 * Mask one value by Terraform's sensitivity and unknown markers, which mirror its shape: `true`
 * marks the whole value at that position, objects and lists mark their members.
 */
export function maskValue(
  value: unknown,
  sensitive: unknown,
  unknown: unknown = undefined,
  depth = 0,
): JsonValue {
  if (sensitive === true) return SENSITIVE;
  if (unknown === true) return UNKNOWN;
  if (depth > MAX_DEPTH) return "(too deep)";
  if (value === undefined || value === null) return null;
  if (typeof value === "string")
    return value.length > MAX_VIEW_STRING
      ? `${value.slice(0, MAX_VIEW_STRING)}... (${value.length - MAX_VIEW_STRING} more characters)`
      : value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const out: JsonValue[] = value.map((item, i) =>
      maskValue(item, own(sensitive, i), own(unknown, i), depth + 1),
    );
    // Members known only after apply may be absent from `after`.
    if (Array.isArray(unknown))
      for (let i = value.length; i < unknown.length; i++)
        if (unknown[i] === true) out.push(UNKNOWN);
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value))
      out[key] = maskValue(
        item,
        own(sensitive, key),
        own(unknown, key),
        depth + 1,
      );
    if (unknown && typeof unknown === "object" && !Array.isArray(unknown))
      for (const [key, marker] of Object.entries(unknown))
        if (marker === true && !Object.hasOwn(out, key)) out[key] = UNKNOWN;
    return out;
  }
  return null;
}

/** One resource change as the viewer shows it. */
export function changeView(
  change: ResourceChange,
  obligations: readonly string[] = [],
): ChangeView {
  const c = change.change;
  return {
    address: change.address,
    module: modulePathOfChange(change),
    mode: change.mode,
    type: change.type,
    name: change.name,
    provider: change.provider_name,
    kind: changeKind(change),
    actions: [...c.actions],
    ...(change.action_reason ? { actionReason: change.action_reason } : {}),
    before: maskValue(c.before, c.before_sensitive),
    after: maskValue(c.after, c.after_sensitive, c.after_unknown),
    obligations: [...obligations].sort(),
  };
}

/**
 * The plan's changing instances (managed, not no-op or read) in plan order, each with the
 * obligations that matched it.
 */
export function planChangeViews(
  plan: Plan,
  obligationChanges: Readonly<Record<string, readonly string[]>> = {},
): ChangeView[] {
  const byAddress = new Map<string, string[]>();
  for (const [obligation, addresses] of Object.entries(obligationChanges))
    for (const address of addresses) {
      const list = byAddress.get(address) ?? [];
      list.push(obligation);
      byAddress.set(address, list);
    }
  return (plan.resource_changes ?? [])
    .filter(isChanging)
    .map((change) => changeView(change, byAddress.get(change.address)));
}
