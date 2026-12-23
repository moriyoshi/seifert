import { z } from "zod";
import {
  buildConfigGraph,
  type ConfigGraph,
  dependents,
} from "./config-graph.js";
import { type ChangeKind, changeKind, isChanging } from "./plan-analysis.js";
import {
  changeConfigAddress,
  type Plan,
  type ResourceChange,
} from "./plan-schema.js";
import type { ScannedProvisioner, SourceScan } from "./source-scan.js";
import { moduleInScope } from "./terraform-address.js";

/**
 * Provisioner handling (ARCHITECTURE.md, "Provisioners"). Every provisioner is prohibited unless an
 * admin exception names its resource's exact configuration address and its type.
 *
 * What plan JSON can and cannot tell (checked against Terraform 1.15.8, plan format 1.2):
 * - A resource's `provisioners` list gives each provisioner's `type` and `expressions` only. `when`
 *   is not exposed. Without a source scan a provisioner may be creation-time or destroy-time:
 *   create, replace and delete of a resource with any prohibited provisioner all count as
 *   triggering it. With a source scan (`source-scan.ts`) whose provisioner list for the resource
 *   matches the plan's (same types in the same order), a creation-time provisioner triggers on
 *   create and replace only and a destroy-time one on delete and replace only.
 * - A `removed` block, including its destroy-time provisioners, does not appear in the plan at all.
 *   A delete whose resource has no configuration may therefore run a `removed`-block provisioner.
 *   Such deletes are refused in either mode unless a source scan states which removed addresses
 *   carry provisioners; deletes the scan names are refused, the others proceed.
 */

export const PROVISIONER_TYPES = ["local-exec", "remote-exec", "file"] as const;

export const provisionerPolicySchema = z.strictObject({
  mode: z.enum(["exclude", "reject"]).default("exclude"),
  allow: z
    .array(
      z.strictObject({
        /** A configuration address (no instance keys), matched exactly. */
        address: z.string().min(1),
        types: z.array(z.string().min(1)).min(1),
        /** An obligation the plan must meet whenever it contains this resource's triggering change. */
        requireObligation: z.string().min(1).optional(),
      }),
    )
    .default(() => []),
});

export type ProvisionerPolicy = z.output<typeof provisionerPolicySchema>;

/** A request may switch `exclude` to `reject`, never the reverse. */
export function mergeProvisionerMode(
  stack: ProvisionerPolicy["mode"],
  request: ProvisionerPolicy["mode"] | undefined,
): {
  mode: ProvisionerPolicy["mode"];
  issues: { path: string; message: string }[];
} {
  if (request === "exclude" && stack === "reject")
    return {
      mode: "reject",
      issues: [
        {
          path: "provisioners.mode",
          message:
            "the request may not relax the stack's reject mode to exclude",
        },
      ],
    };
  return { mode: request ?? stack, issues: [] };
}

export interface ExclusionOptions {
  /** Re-plan rounds before giving up (default 3). */
  maxRounds?: number;
  /**
   * The result of scanning the source for `removed` blocks: configuration addresses whose
   * `removed` block carries a provisioner. Without it, every delete of an unconfigured resource is
   * refused.
   */
  removedBlockScan?: { provisionerAddresses: readonly string[] };
  /**
   * Each resource's provisioners with their `when`, by configuration address, from the source
   * scan. A resource missing here, or whose list does not match the plan's by type and order, has
   * every provisioner treated as possibly creation-time and destroy-time.
   */
  provisionerTiming?: ReadonlyMap<string, readonly ScannedProvisioner[]>;
}

/**
 * Exclusion options from a successful source scan. Only pass a scan that covers the plan
 * (`scanCoverageIssues` is empty); otherwise leave both options out.
 */
export function exclusionOptionsFromScan(
  scan: SourceScan,
): Required<Pick<ExclusionOptions, "removedBlockScan" | "provisionerTiming">> {
  const timing = new Map<string, readonly ScannedProvisioner[]>();
  for (const [address, resource] of scan.resources)
    if (resource.provisioners) timing.set(address, resource.provisioners);
  return {
    removedBlockScan: {
      provisionerAddresses: [
        ...new Set(
          scan.removed
            .filter((block) => block.provisioners.length)
            .map((block) => block.address),
        ),
      ].sort(),
    },
    provisionerTiming: timing,
  };
}

/** Whether a provisioner with this `when` runs for a change of this kind. */
function triggers(kind: ChangeKind, when: ScannedProvisioner["when"]): boolean {
  if (kind === "replace" || when === "unknown") return true;
  return when === "create" ? kind === "create" : kind === "delete";
}

export interface ExclusionIssue {
  address: string;
  message: string;
}

export type ExclusionReason =
  | { kind: "provisioner"; types: string[] }
  | { kind: "dependency"; on: string[] }
  | { kind: "widened"; on: string[] };

export interface ExcludedChange {
  address: string;
  action: ChangeKind;
  reason: ExclusionReason;
}

export type ExclusionWarning =
  | { kind: "excluded"; change: ExcludedChange }
  | { kind: "output-not-updated"; output: string; dependsOn: string[] }
  | { kind: "targeting" };

interface ExclusionState {
  round: number;
  /** Excluded instance addresses (with deposed keys folded into the address). */
  excluded: ExcludedChange[];
  /** Configuration nodes whose dependents are excluded. */
  roots: string[];
}

export type ExclusionOutcome =
  | { outcome: "clean"; requiredObligations: string[] }
  | ({
      outcome: "exclude";
      targets: string[];
      warnings: ExclusionWarning[];
      requiredObligations: string[];
    } & ExclusionState)
  | ({
      outcome: "no-applicable-changes";
      warnings: ExclusionWarning[];
      requiredObligations: string[];
    } & ExclusionState)
  | { outcome: "rejected"; issues: ExclusionIssue[] };

const TRIGGERING: readonly ChangeKind[] = ["create", "replace", "delete"];

interface Analysis {
  offending: { change: ResourceChange; types: string[] }[];
  issues: ExclusionIssue[];
  requiredObligations: Set<string>;
}

function analyse(
  plan: Plan,
  graph: ConfigGraph,
  policy: ProvisionerPolicy,
  options: ExclusionOptions,
): Analysis {
  const analysis: Analysis = {
    offending: [],
    issues: [],
    requiredObligations: new Set(),
  };
  for (const change of plan.resource_changes) {
    if (change.mode !== "managed") continue;
    const kind = changeKind(change);
    if (!TRIGGERING.includes(kind)) continue;
    const address = changeConfigAddress(change);
    const config = graph.resources.get(address);
    if (!config) {
      if (kind !== "delete") continue;
      const scan = options.removedBlockScan;
      if (!scan)
        analysis.issues.push({
          address: change.address,
          message:
            "deleting a resource that has no configuration may run a removed-block provisioner, which plan JSON does not show; refused until the source scan can rule it out",
        });
      else if (scan.provisionerAddresses.includes(address))
        analysis.issues.push({
          address: change.address,
          message: "a removed block for this resource carries a provisioner",
        });
      continue;
    }
    const exception = policy.allow.find((entry) => entry.address === address);
    const planned = config.provisioners ?? [];
    const timing = options.provisionerTiming?.get(address);
    const matched =
      timing?.length === planned.length &&
      timing.every((p, i) => p.type === planned[i]?.type);
    const running = planned.filter((_, i) =>
      triggers(kind, matched ? (timing?.[i]?.when ?? "unknown") : "unknown"),
    );
    const types = running
      .map((p) => p.type)
      .filter((type) => !exception?.types.includes(type));
    const excepted = running.some((p) => exception?.types.includes(p.type));
    if (excepted && exception?.requireObligation)
      analysis.requiredObligations.add(exception.requireObligation);
    if (types.length)
      analysis.offending.push({ change, types: [...new Set(types)].sort() });
  }
  return analysis;
}

const changeKey = (change: ResourceChange) => change.address;

function buildOutcome(
  plan: Plan,
  graph: ConfigGraph,
  state: ExclusionState,
  requiredObligations: Set<string>,
): ExclusionOutcome {
  const excludedSet = new Set(state.excluded.map((e) => e.address));
  const targets = [
    ...new Set(
      plan.resource_changes
        .filter((c) => isChanging(c) && !excludedSet.has(changeKey(c)))
        .map(changeKey),
    ),
  ].sort();
  const warnings: ExclusionWarning[] = state.excluded.map((change) => ({
    kind: "excluded",
    change,
  }));
  const reach = dependents(graph, state.roots);
  for (const output of graph.rootOutputs) {
    const causes = reach.get(output);
    if (causes)
      warnings.push({
        kind: "output-not-updated",
        output,
        dependsOn: [...causes].sort(),
      });
  }
  const obligations = [...requiredObligations].sort();
  if (!targets.length)
    return {
      outcome: "no-applicable-changes",
      warnings,
      requiredObligations: obligations,
      ...state,
    };
  warnings.push({ kind: "targeting" });
  return {
    outcome: "exclude",
    targets,
    warnings,
    requiredObligations: obligations,
    ...state,
  };
}

/** Exclude every changing instance of the nodes that depend on `roots` (and not yet excluded). */
function excludeDependents(
  plan: Plan,
  graph: ConfigGraph,
  roots: readonly string[],
  excluded: ExcludedChange[],
): number {
  const already = new Set(excluded.map((e) => e.address));
  const reach = dependents(graph, roots);
  let added = 0;
  for (const change of plan.resource_changes) {
    if (!isChanging(change) || already.has(changeKey(change))) continue;
    const causes = reach.get(changeConfigAddress(change));
    if (!causes) continue;
    excluded.push({
      address: changeKey(change),
      action: changeKind(change),
      reason: { kind: "dependency", on: [...causes].sort() },
    });
    already.add(changeKey(change));
    added++;
  }
  return added;
}

/**
 * Round one: find the instances whose prohibited provisioners would run, and either reject the
 * plan (`reject` mode) or compute the instances to exclude and the targets for the re-plan.
 */
export function analyzeProvisioners(
  plan: Plan,
  policy: ProvisionerPolicy,
  options: ExclusionOptions = {},
): ExclusionOutcome {
  const graph = buildConfigGraph(plan.configuration.root_module);
  const analysis = analyse(plan, graph, policy, options);
  if (analysis.issues.length)
    return { outcome: "rejected", issues: analysis.issues };
  if (!analysis.offending.length)
    return {
      outcome: "clean",
      requiredObligations: [...analysis.requiredObligations].sort(),
    };
  if (policy.mode === "reject")
    return {
      outcome: "rejected",
      issues: analysis.offending.map(({ change, types }) => ({
        address: change.address,
        message: `prohibited provisioner ${types.join(", ")} would run on ${changeKind(change)}`,
      })),
    };
  const excluded: ExcludedChange[] = analysis.offending.map(
    ({ change, types }) => ({
      address: changeKey(change),
      action: changeKind(change),
      reason: { kind: "provisioner", types },
    }),
  );
  const roots = [
    ...new Set(
      analysis.offending.map(({ change }) => changeConfigAddress(change)),
    ),
  ].sort();
  excludeDependents(plan, graph, roots, excluded);
  return buildOutcome(
    plan,
    graph,
    { round: 1, excluded, roots },
    analysis.requiredObligations,
  );
}

export type Verification =
  | { ok: true }
  | { ok: false; slipped: string[]; unexpected: string[] };

/**
 * Check the targeted plan: it may change only the targets, and none of its changes may trigger a
 * prohibited provisioner.
 */
export function verifyTargetedPlan(
  outcome: Extract<ExclusionOutcome, { outcome: "exclude" }>,
  targeted: Plan,
  policy: ProvisionerPolicy,
  options: ExclusionOptions = {},
): Verification {
  const targets = new Set(outcome.targets);
  const excluded = new Set(outcome.excluded.map((e) => e.address));
  const graph = buildConfigGraph(targeted.configuration.root_module);
  const analysis = analyse(targeted, graph, policy, options);
  const slipped = new Set<string>([
    ...analysis.offending.map((o) => o.change.address),
    ...analysis.issues.map((i) => i.address),
  ]);
  const unexpected = new Set<string>();
  for (const change of targeted.resource_changes) {
    if (!isChanging(change) || targets.has(changeKey(change))) continue;
    if (excluded.has(changeKey(change))) slipped.add(change.address);
    else unexpected.add(change.address);
  }
  return slipped.size || unexpected.size
    ? {
        ok: false,
        slipped: [...slipped].sort(),
        unexpected: [...unexpected].sort(),
      }
    : { ok: true };
}

/**
 * The next round after a failed verification. Instances absent from the analysed plan make the
 * plans inconsistent and the job is refused. Otherwise the slipped instances' dependents are
 * excluded; when the graph names none that are still targeted, the exclusion widens to every
 * target in the same module or its ancestors. After `maxRounds` the job is refused.
 */
export function extendExclusion(
  plan: Plan,
  outcome: Extract<ExclusionOutcome, { outcome: "exclude" }>,
  verification: Extract<Verification, { ok: false }>,
  options: ExclusionOptions = {},
): ExclusionOutcome {
  const maxRounds = options.maxRounds ?? 3;
  if (verification.unexpected.length)
    return {
      outcome: "rejected",
      issues: verification.unexpected.map((address) => ({
        address,
        message:
          "the targeted plan changes an instance the analysed plan did not",
      })),
    };
  if (outcome.round >= maxRounds)
    return {
      outcome: "rejected",
      issues: verification.slipped.map((address) => ({
        address,
        message: `provisioner exclusion did not converge in ${maxRounds} rounds`,
      })),
    };
  const graph = buildConfigGraph(plan.configuration.root_module);
  const excluded = outcome.excluded.map((e) => ({ ...e }));
  const byAddress = new Map(
    plan.resource_changes.map((c) => [changeKey(c), c]),
  );
  const slippedNodes = new Set<string>();
  for (const address of verification.slipped) {
    const change = byAddress.get(address);
    if (change) slippedNodes.add(changeConfigAddress(change));
  }
  const roots = [...new Set([...outcome.roots, ...slippedNodes])].sort();
  let added = excludeDependents(plan, graph, [...slippedNodes], excluded);
  if (!added) {
    // The graph missed the dependency that pulled the slipped instances in: widen.
    const already = new Set(excluded.map((e) => e.address));
    const modules = [...slippedNodes].map(
      (node) => graph.resources.get(node)?.modulePath ?? "",
    );
    for (const target of outcome.targets) {
      const change = byAddress.get(target);
      if (!change || already.has(target)) continue;
      const path =
        graph.resources.get(changeConfigAddress(change))?.modulePath ?? "";
      // Same module, or a module that contains the slipped one.
      if (modules.some((m) => (path === "" ? true : moduleInScope(m, path)))) {
        excluded.push({
          address: target,
          action: changeKind(change),
          reason: { kind: "widened", on: [...slippedNodes].sort() },
        });
        added++;
      }
    }
  }
  if (!added)
    return {
      outcome: "rejected",
      issues: verification.slipped.map((address) => ({
        address,
        message:
          "provisioner exclusion cannot find what pulls this instance into the targeted plan",
      })),
    };
  return buildOutcome(
    plan,
    graph,
    { round: outcome.round + 1, excluded, roots },
    new Set(outcome.requiredObligations),
  );
}
