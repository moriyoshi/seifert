import { z } from "zod";
import { changeWindowsSchema, mergeChangeWindows } from "./change-windows.js";
import {
  type ChangeKind,
  changeKind,
  isChanging,
  matchesScope,
  modulePathOfChange,
  summarizeChanges,
} from "./plan-analysis.js";
import type { Plan, ResourceChange } from "./plan-schema.js";
import { isModuleScope, moduleInScope } from "./terraform-address.js";

const count = z.number().int().nonnegative();

const denyRuleSchema = z
  .strictObject({
    type: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/)
      .optional(),
    /** An instance address or a configuration address, matched exactly. */
    address: z.string().min(1).optional(),
    /** Defaults to every changing action. */
    actions: z
      .array(z.enum(["create", "update", "delete", "replace", "forget"]))
      .min(1)
      .optional(),
  })
  .refine((rule) => rule.type !== undefined || rule.address !== undefined, {
    message: "a deny rule needs a type or an address",
  });

export type DenyRule = z.output<typeof denyRuleSchema>;

export const planPreconditionsSchema = z.strictObject({
  /** Deletes plus replaces. */
  maxDestroy: count.optional(),
  maxReplace: count.optional(),
  maxChanges: count.optional(),
  deny: z.array(denyRuleSchema).optional(),
  /** `root` or module paths without instance keys; nested modules are included. */
  allowedModules: z
    .array(
      z.string().refine(isModuleScope, {
        message: "must be root or a module path without instance keys",
      }),
    )
    .min(1)
    .optional(),
  expectNoChanges: z.boolean().optional(),
});

/**
 * Preconditions from the stack config or a request. A request may only tighten the stack's:
 * see `mergePreconditions`.
 */
export const preconditionsSchema = z.strictObject({
  /** Git refs a job may use; exact matches. */
  allowedRefs: z.array(z.string().min(1)).min(1).optional(),
  /** Tags every job must carry. */
  requiredJobTags: z.array(z.string().min(1)).optional(),
  /** Change window policies; all must hold (see `change-windows.ts`). */
  changeWindows: changeWindowsSchema.optional(),
  plan: planPreconditionsSchema.optional(),
});

export type Preconditions = z.output<typeof preconditionsSchema>;
export type PlanPreconditions = z.output<typeof planPreconditionsSchema>;

export interface PreconditionIssue {
  path: string;
  message: string;
}

const minimum = (
  stack: number | undefined,
  request: number | undefined,
  path: string,
  issues: PreconditionIssue[],
): number | undefined => {
  if (request === undefined) return stack;
  if (stack === undefined) return request;
  if (request > stack)
    issues.push({
      path,
      message: `the request may only tighten the stack's limit of ${stack}, not raise it to ${request}`,
    });
  return Math.min(stack, request);
};

/** Values allowed by both lists; a request naming a value the stack does not allow is an issue. */
const narrow = (
  stack: readonly string[] | undefined,
  request: readonly string[] | undefined,
  path: string,
  issues: PreconditionIssue[],
  covers: (allowed: string, value: string) => boolean = (a, v) => a === v,
): string[] | undefined => {
  if (request === undefined) return stack && [...stack];
  if (stack === undefined) return [...request];
  const kept: string[] = [];
  for (const value of request)
    if (stack.some((allowed) => covers(allowed, value))) kept.push(value);
    else
      issues.push({
        path,
        message: `the request may only narrow the stack's list; ${JSON.stringify(value)} is not allowed by it`,
      });
  return kept;
};

const sameRule = (a: DenyRule, b: DenyRule) =>
  a.type === b.type &&
  a.address === b.address &&
  JSON.stringify(a.actions ?? null) === JSON.stringify(b.actions ?? null);

/**
 * Merge a request's preconditions into the stack's, strictest wins. Attempts to loosen are reported
 * as issues (the caller refuses the request); the merged result is still the strictest reading.
 */
export function mergePreconditions(
  stack: Preconditions,
  request: Preconditions | undefined,
): { merged: Preconditions; issues: PreconditionIssue[] } {
  const issues: PreconditionIssue[] = [];
  if (!request) return { merged: structuredClone(stack), issues };
  const merged: Preconditions = {};
  const refs = narrow(
    stack.allowedRefs,
    request.allowedRefs,
    "preconditions.allowedRefs",
    issues,
  );
  if (refs) merged.allowedRefs = refs;
  const tags = [
    ...new Set([
      ...(stack.requiredJobTags ?? []),
      ...(request.requiredJobTags ?? []),
    ]),
  ];
  if (tags.length) merged.requiredJobTags = tags;
  const windows = mergeChangeWindows(
    stack.changeWindows,
    request.changeWindows,
  );
  if (windows) merged.changeWindows = windows;
  const s = stack.plan ?? {};
  const r = request.plan ?? {};
  const plan: PlanPreconditions = {};
  const maxDestroy = minimum(
    s.maxDestroy,
    r.maxDestroy,
    "preconditions.plan.maxDestroy",
    issues,
  );
  if (maxDestroy !== undefined) plan.maxDestroy = maxDestroy;
  const maxReplace = minimum(
    s.maxReplace,
    r.maxReplace,
    "preconditions.plan.maxReplace",
    issues,
  );
  if (maxReplace !== undefined) plan.maxReplace = maxReplace;
  const maxChanges = minimum(
    s.maxChanges,
    r.maxChanges,
    "preconditions.plan.maxChanges",
    issues,
  );
  if (maxChanges !== undefined) plan.maxChanges = maxChanges;
  const deny = [...(s.deny ?? [])];
  for (const rule of r.deny ?? [])
    if (!deny.some((existing) => sameRule(existing, rule))) deny.push(rule);
  if (deny.length) plan.deny = deny;
  const modules = narrow(
    s.allowedModules,
    r.allowedModules,
    "preconditions.plan.allowedModules",
    issues,
    (allowed, value) =>
      allowed === "root"
        ? value === "root"
        : value !== "root" && moduleInScope(value, allowed),
  );
  if (modules) plan.allowedModules = modules;
  if (s.expectNoChanges === true && r.expectNoChanges === false)
    issues.push({
      path: "preconditions.plan.expectNoChanges",
      message: "the request may not turn off the stack's expectNoChanges",
    });
  if (s.expectNoChanges === true || r.expectNoChanges === true)
    plan.expectNoChanges = true;
  if (Object.keys(plan).length) merged.plan = plan;
  return { merged, issues };
}

export type PlanCheck =
  | "maxDestroy"
  | "maxReplace"
  | "maxChanges"
  | "deny"
  | "allowedModules"
  | "expectNoChanges";

export interface PlanCheckResult {
  check: PlanCheck;
  path: string;
  passed: boolean;
  message: string;
  /** The offending instance addresses, when the check names any. */
  addresses: string[];
}

function denies(rule: DenyRule, change: ResourceChange): boolean {
  if (rule.type !== undefined && rule.type !== change.type) return false;
  if (
    rule.address !== undefined &&
    !matchesScope(change, { addresses: [rule.address] })
  )
    return false;
  const kind: ChangeKind = changeKind(change);
  return (
    rule.actions === undefined || (rule.actions as string[]).includes(kind)
  );
}

/** Evaluate the plan-phase preconditions against a plan. Every configured check yields a result. */
export function evaluatePlanPreconditions(
  plan: Plan,
  preconditions: PlanPreconditions | undefined,
): { passed: boolean; results: PlanCheckResult[] } {
  const results: PlanCheckResult[] = [];
  if (!preconditions) return { passed: true, results };
  const changing = plan.resource_changes.filter(isChanging);
  const summary = summarizeChanges(plan.resource_changes);
  const limit = (
    check: "maxDestroy" | "maxReplace" | "maxChanges",
    limitValue: number | undefined,
    actual: number,
    noun: string,
    selected: (change: ResourceChange) => boolean,
  ) => {
    if (limitValue === undefined) return;
    const passed = actual <= limitValue;
    results.push({
      check,
      path: `preconditions.plan.${check}`,
      passed,
      message: passed
        ? `${actual} ${noun} within the limit of ${limitValue}`
        : `${actual} ${noun} exceed the limit of ${limitValue}`,
      addresses: passed ? [] : changing.filter(selected).map((c) => c.address),
    });
  };
  limit(
    "maxDestroy",
    preconditions.maxDestroy,
    summary.destroyed,
    "destroyed instances (deletes and replaces)",
    (c) => ["delete", "replace"].includes(changeKind(c)),
  );
  limit(
    "maxReplace",
    preconditions.maxReplace,
    summary.replace,
    "replaced instances",
    (c) => changeKind(c) === "replace",
  );
  limit(
    "maxChanges",
    preconditions.maxChanges,
    summary.changes,
    "changed instances",
    () => true,
  );
  for (const [i, rule] of (preconditions.deny ?? []).entries()) {
    const hits = changing.filter((change) => denies(rule, change));
    results.push({
      check: "deny",
      path: `preconditions.plan.deny[${i}]`,
      passed: hits.length === 0,
      message: hits.length
        ? `denied changes: ${hits.map((c) => `${c.address} (${changeKind(c)})`).join(", ")}`
        : "no denied changes",
      addresses: hits.map((c) => c.address),
    });
  }
  if (preconditions.allowedModules) {
    const allowed = preconditions.allowedModules;
    const outside = changing.filter(
      (change) =>
        !allowed.some((scope) =>
          moduleInScope(modulePathOfChange(change), scope),
        ),
    );
    results.push({
      check: "allowedModules",
      path: "preconditions.plan.allowedModules",
      passed: outside.length === 0,
      message: outside.length
        ? `changes outside the allowed modules: ${outside.map((c) => c.address).join(", ")}`
        : "all changes are inside the allowed modules",
      addresses: outside.map((c) => c.address),
    });
  }
  if (preconditions.expectNoChanges) {
    results.push({
      check: "expectNoChanges",
      path: "preconditions.plan.expectNoChanges",
      passed: changing.length === 0,
      message: changing.length
        ? `expected no changes, found ${changing.length}`
        : "no changes",
      addresses: changing.map((c) => c.address),
    });
  }
  return { passed: results.every((r) => r.passed), results };
}
