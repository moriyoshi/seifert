/**
 * The approval policy of a stack (ARCHITECTURE.md, "Approvals"): stages of obligations, each
 * obligation a change scope and a quorum. A registry entry states `approval: none` or such a
 * policy (`stack-registry.ts`). Everything is validated here with path-named issues; settings the
 * slice does not support are refused rather than ignored (the schema is strict).
 *
 * Decisions taken where the architecture was silent (S7, recorded in ARCHITECTURE.md):
 *
 * - **Tiers** are part of the policy (`tiers`, `plan-analysis.ts`'s first-match list). The default
 *   is `standard` for a plan that destroys nothing and `destructive` for one that deletes or
 *   replaces anything. A stage's `when.tier` names tiers of the policy.
 * - **Destructive** means the tier is named `destructive` or the plan deletes or replaces an
 *   instance, whatever the tier list says, so a renamed tier cannot switch off the rule that an AI
 *   is never the only approver of a destructive plan.
 * - **`reviewers`** are canonical IDs of AI principals (external agents approving through the
 *   API, identified by their `actor`) or, by a bare name or `reviewer:<name>`, the deployment's
 *   managed reviewers (S11a, `reviewer.ts`): the registry compile refuses a name the deployment
 *   does not define or whose evaluation is missing or stale. A managed reviewer is called once per
 *   plan, so it may be named in the obligations of one stage only. An `ai` count needs
 *   `reviewers`; an AI counts towards `ai` or `any` only when it is listed.
 * - **Grants** in an obligation are claim conditions (the grant matcher, `conditionsMatch`) with
 *   an optional `issuer`, matched on top of the `plan:approve` scope the approver's own source
 *   grants: the scope keeps one source's claims from satisfying rules written for another.
 * - **`exclusive`** is a property of an obligation's `require`: a principal counts towards an
 *   exclusive obligation only when it approved no other obligation of the plan.
 * - **`rejectPolicy`**: `end` (default) ends the plan as `REJECTED` on a rejection from an
 *   eligible approver; `count` records the rejection, which then simply does not count.
 * - **`replanOnStale`**: refused for `true` until a later slice (TODO(Later)); the default is false.
 */
import { z } from "zod";
import { type ClaimPath, RESERVED_CLAIM_SEGMENTS } from "./claims.js";
import { changeScopeSchema, tierPolicySchema } from "./plan-analysis.js";
import { CANONICAL_ID } from "./principal.js";
import {
  managedReviewerName,
  namesManagedReviewer,
  REVIEWER_NAME,
} from "./reviewer.js";

/** `30s`, `45m`, `2h`, `7d` (the registry's duration rule). */
const DURATION = /^([1-9][0-9]{0,6})(s|m|h|d)$/;
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
export function approvalDurationMs(text: string): number {
  const match = DURATION.exec(text);
  if (!match) throw new RangeError(`not a duration: ${text}`);
  return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
}
const duration = z
  .string()
  .regex(DURATION, "must be a whole number followed by s, m, h or d");

export const STAGE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const OBLIGATION_ID = /^[a-z][a-z0-9-]{0,63}$/;
/** Bounds that keep evaluation cheap and the plan record small. */
export const MAX_STAGES = 10;
export const MAX_OBLIGATIONS = 32;
const MAX_REQUIRE_DEPTH = 3;
const MAX_CHILDREN = 10;
const MAX_COUNT = 20;

const claimSegment = z
  .string()
  .min(1)
  .max(100)
  .refine((s) => !RESERVED_CLAIM_SEGMENTS.includes(s), {
    message: "must not be a reserved name (__proto__, constructor, prototype)",
  });
const claimPath: z.ZodType<ClaimPath> = z.union([
  claimSegment,
  z.array(claimSegment).min(1).max(5),
]);
const claimValue = z.union([
  z
    .string()
    .min(1)
    .max(256)
    .refine((s) => !s.includes("*") && !s.includes("?"), {
      message: "must not contain wildcards",
    }),
  z.number().refine(Number.isFinite, { message: "must be finite" }),
  z.boolean(),
]);

/** Who may count towards an obligation: claim conditions, optionally of one issuer only. */
export const obligationGrantSchema = z
  .strictObject({
    /** The principal's `issuer` (a token's `iss`, or `proxy:<preset>`). */
    issuer: z.string().min(1).max(512).optional(),
    claim: claimPath.optional(),
    value: claimValue.optional(),
    all: z
      .array(z.strictObject({ claim: claimPath, value: claimValue }))
      .min(1)
      .max(10)
      .optional(),
  })
  .superRefine((grant, ctx) => {
    if ((grant.claim === undefined) !== (grant.value === undefined))
      ctx.addIssue({ code: "custom", message: "claim and value go together" });
    if (grant.claim === undefined && grant.all === undefined)
      ctx.addIssue({
        code: "custom",
        message: "needs claim and value, or all",
      });
  });
export type ObligationGrant = z.output<typeof obligationGrantSchema>;

export interface RequireNode {
  human?: number;
  ai?: number;
  any?: number;
  all_of?: RequireNode[];
  any_of?: RequireNode[];
  /** Counted approvers must differ in this claim; one without it does not count. */
  distinctBy?: ClaimPath;
  /** Every listed grant must hold (here and on every enclosing node). */
  grants?: ObligationGrant[];
  /** Canonical IDs of the AI principals that may count towards `ai` and `any`. */
  reviewers?: string[];
  /** Top level only: a principal counting here counts towards no other obligation. */
  exclusive?: boolean;
}

const count = z.number().int().min(1).max(MAX_COUNT);
export const requireNodeSchema: z.ZodType<RequireNode> = z.lazy(() =>
  z.strictObject({
    human: count.optional(),
    ai: count.optional(),
    any: count.optional(),
    all_of: z.array(requireNodeSchema).min(1).max(MAX_CHILDREN).optional(),
    any_of: z.array(requireNodeSchema).min(1).max(MAX_CHILDREN).optional(),
    distinctBy: claimPath.optional(),
    grants: z.array(obligationGrantSchema).min(1).max(10).optional(),
    reviewers: z.array(z.string().min(1).max(544)).min(1).max(20).optional(),
    exclusive: z.boolean().optional(),
  }),
);

const obligationSchema = z.strictObject({
  id: z.string().regex(OBLIGATION_ID, "lowercase letters, digits and hyphens"),
  /** The changes the obligation covers; it is dropped when its scope matches nothing. */
  scope: changeScopeSchema,
  require: requireNodeSchema,
  /** Approvals of an earlier plan count when this obligation's fingerprint is unchanged. */
  carryOver: z.boolean().default(true),
  rejectPolicy: z.enum(["end", "count"]).default("end"),
  /** The obligation is met no earlier than this long after its stage opened. */
  minWait: duration.optional(),
});
export type ObligationPolicy = z.output<typeof obligationSchema>;

const stageSchema = z.strictObject({
  name: z.string().regex(STAGE_NAME, "lowercase letters, digits and hyphens"),
  /** The stage applies only to plans of these tiers. */
  when: z
    .strictObject({
      tier: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    })
    .optional(),
  /** Approvals given before the stage opened are held and count once it opens. */
  acceptEarly: z.boolean().default(false),
  /** From the stage's opening; past it, the plan is `APPROVAL_EXPIRED`. */
  timeout: duration.optional(),
  /** The stage completes no earlier than this long after it opened. */
  minWait: duration.optional(),
  obligations: z.array(obligationSchema).min(1).max(MAX_OBLIGATIONS),
});
export type StagePolicy = z.output<typeof stageSchema>;

const DEFAULT_TIERS = [
  { name: "standard", when: { maxDestroy: 0 } },
  { name: "destructive" },
];

export const approvalPolicySchema = z
  .strictObject({
    /** From the gate's opening; past it, the plan is `APPROVAL_EXPIRED`. */
    timeout: duration.default("48h"),
    /** Approvals stop counting this long after they were given, carried over or not. */
    approvalTtl: duration.default("7d"),
    /** The plan's requester (its token's `canonicalId`) cannot approve it. */
    separationOfDuties: z.boolean().default(true),
    /** TODO(Later): re-plan a plan made stale by another apply. Only `false` until then. */
    replanOnStale: z.boolean().default(false),
    /** Carry-over also requires the same source version (strict); lenient by default. */
    carryOverRequiresSameSha: z.boolean().default(false),
    /** Risk tiers, first match wins; the default tells `standard` from `destructive`. */
    tiers: tierPolicySchema.default(DEFAULT_TIERS),
    stages: z.array(stageSchema).min(1).max(MAX_STAGES),
  })
  .superRefine((policy, ctx) => {
    if (policy.replanOnStale)
      ctx.addIssue({
        code: "custom",
        path: ["replanOnStale"],
        message: "re-planning stale plans is not supported yet; set false",
      });
    const tiers = new Set(policy.tiers.map((t) => t.name));
    const stages = new Set<string>();
    /** The stage each managed reviewer is first named in. */
    const reviewerStage = new Map<string, number>();
    const ids = new Set<string>();
    let humanPossible = false;
    for (const [s, stage] of policy.stages.entries()) {
      if (stages.has(stage.name))
        ctx.addIssue({
          code: "custom",
          path: ["stages", s, "name"],
          message: `duplicate stage ${stage.name}`,
        });
      stages.add(stage.name);
      const when = stage.when?.tier;
      for (const tier of when === undefined ? [] : [when].flat())
        if (!tiers.has(tier))
          ctx.addIssue({
            code: "custom",
            path: ["stages", s, "when", "tier"],
            message: `no tier ${tier} in the policy's tiers`,
          });
      for (const [o, obligation] of stage.obligations.entries()) {
        const at = ["stages", s, "obligations", o];
        if (ids.has(obligation.id))
          ctx.addIssue({
            code: "custom",
            path: [...at, "id"],
            message: `duplicate obligation ${obligation.id}`,
          });
        ids.add(obligation.id);
        if (requireIssues(obligation.require, [...at, "require"], 0, ctx))
          humanPossible = true;
        for (const entry of managedReviewerEntries(obligation.require, [
          ...at,
          "require",
        ])) {
          const first = reviewerStage.get(entry.name);
          if (first === undefined) reviewerStage.set(entry.name, s);
          else if (first !== s)
            ctx.addIssue({
              code: "custom",
              path: entry.path,
              message: `managed reviewer ${entry.name} is named in stage ${policy.stages[first]?.name} already: it is called once per plan, so name it in one stage only`,
            });
        }
      }
    }
    if (!humanPossible && policy.stages.length > 0)
      ctx.addIssue({
        code: "custom",
        path: ["stages"],
        message:
          "no obligation can count a human, but an AI can never be the only approver of a destructive plan",
      });
  });
export type ApprovalPolicy = z.output<typeof approvalPolicySchema>;
export type ApprovalPolicyInput = z.input<typeof approvalPolicySchema>;

/** Checks of one require node; returns whether a human can count anywhere in it. */
function requireIssues(
  node: RequireNode,
  path: (string | number)[],
  depth: number,
  ctx: z.RefinementCtx,
): boolean {
  const issue = (message: string, at: (string | number)[] = path) =>
    ctx.addIssue({ code: "custom", path: at, message });
  const counts = [node.human, node.ai, node.any].some((c) => c !== undefined);
  const combinators = [node.all_of, node.any_of].filter(Boolean).length;
  if (depth > MAX_REQUIRE_DEPTH)
    issue(`nested deeper than ${MAX_REQUIRE_DEPTH} levels`);
  if ((counts ? 1 : 0) + combinators !== 1)
    issue("needs exactly one of: counts (human, ai, any), all_of, any_of");
  if (node.exclusive !== undefined && depth > 0)
    issue("exclusive applies to an obligation's require only", [
      ...path,
      "exclusive",
    ]);
  if (combinators && (node.distinctBy !== undefined || node.reviewers))
    issue("distinctBy and reviewers belong on a node with counts");
  if (node.ai !== undefined && !node.reviewers)
    issue("an ai count needs reviewers: an AI counts only where it is named", [
      ...path,
      "ai",
    ]);
  if (node.reviewers && node.ai === undefined && node.any === undefined)
    issue("reviewers apply to ai and any counts only", [...path, "reviewers"]);
  for (const [i, reviewer] of (node.reviewers ?? []).entries()) {
    const at = [...path, "reviewers", i];
    if (namesManagedReviewer(reviewer)) {
      if (managedReviewerName(reviewer) === undefined)
        issue(
          `a managed reviewer's name (${REVIEWER_NAME.source}: a key of the deployment's reviewers), or an AI principal's canonical ID`,
          at,
        );
    } else if (!CANONICAL_ID.test(reviewer)) issue("not a canonical ID", at);
  }
  if (
    node.reviewers &&
    new Set(node.reviewers.map((r) => managedReviewerName(r) ?? r)).size !==
      node.reviewers.length
  )
    issue("names a reviewer twice", [...path, "reviewers"]);
  let human = node.human !== undefined || node.any !== undefined;
  for (const key of ["all_of", "any_of"] as const)
    for (const [i, child] of (node[key] ?? []).entries())
      if (requireIssues(child, [...path, key, i], depth + 1, ctx)) human = true;
  return human;
}

/** Every obligation of a policy, in stage order, with its stage. */
export function policyObligations(
  policy: ApprovalPolicy,
): { stage: StagePolicy; obligation: ObligationPolicy }[] {
  return policy.stages.flatMap((stage) =>
    stage.obligations.map((obligation) => ({ stage, obligation })),
  );
}

/** The managed reviewers a require tree names, with each entry's path. */
export function managedReviewerEntries(
  node: RequireNode,
  path: (string | number)[] = [],
): { name: string; path: (string | number)[] }[] {
  const out: { name: string; path: (string | number)[] }[] = [];
  for (const [i, entry] of (node.reviewers ?? []).entries()) {
    const name = managedReviewerName(entry);
    if (name !== undefined) out.push({ name, path: [...path, "reviewers", i] });
  }
  for (const key of ["all_of", "any_of"] as const)
    for (const [i, child] of (node[key] ?? []).entries())
      out.push(...managedReviewerEntries(child, [...path, key, i]));
  return out;
}

/** The managed reviewers a policy names, each with the obligations naming it. */
export function policyManagedReviewers(
  policy: ApprovalPolicy,
): Map<string, { stage: string; obligations: string[] }> {
  const out = new Map<string, { stage: string; obligations: string[] }>();
  for (const { stage, obligation } of policyObligations(policy))
    for (const { name } of managedReviewerEntries(obligation.require)) {
      const entry = out.get(name) ?? { stage: stage.name, obligations: [] };
      if (!entry.obligations.includes(obligation.id))
        entry.obligations.push(obligation.id);
      out.set(name, entry);
    }
  return out;
}
