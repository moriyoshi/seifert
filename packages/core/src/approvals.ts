/**
 * The approval evaluator (ARCHITECTURE.md, "Approvals"): a pure function of the plan, the stack's
 * policy, the plan's decision records, the gate's stage opening times and the time. The workflow's
 * gate step and the API both call it; nothing here reads a store or a clock.
 *
 * - **Obligations apply** deterministically from the plan: an obligation whose scope matched no
 *   change (the runner reports the addresses per obligation) is dropped, unless the plan requires
 *   it by id (an allowed provider or provisioner exception naming it). An obligation the plan
 *   reports nothing about (the policy gained it after the plan) applies: fail-closed.
 * - **Stages** apply when their `when.tier` holds and at least one of their obligations applies;
 *   they open in order, each once every earlier one is met. The gate records the opening times.
 * - **Counting**: a principal's latest decision per obligation wins (`withdraw` and `reject` end
 *   an approval). An approval counts while it is bound to this plan's hash and the obligation's
 *   fingerprint, younger than `approvalTtl` (from when it was first given, also across
 *   carry-over), and, in a stage without `acceptEarly`, given after the stage opened (carried
 *   approvals count once their stage opens). Quorum counts principals by `canonicalId` and
 *   `actor`: only `human` and `ai` principals count (`workload` and `unknown` never do), an AI
 *   only where an `ai` or `any` count names it in `reviewers` (a managed reviewer by its name,
 *   S11a); with separation of duties the plan's requester never counts. An `abstain` (a managed
 *   reviewer's) changes nothing.
 * - **Destructive plans** need at least one counted human approval, whatever the policy says.
 * - **Rejection** from an eligible approver of an applicable obligation ends the plan (`REJECTED`)
 *   unless the obligation sets `rejectPolicy: count`.
 * - **Unmeetable**: a managed reviewer gives one verdict per plan, so once those named by an
 *   applicable obligation have answered (an abstention included) and its `ai` count cannot be
 *   reached, the plan ends at once (`REJECTED`) rather than wait for the timeout. Humans, `any`
 *   counts and external AI principals can always still come.
 * - **Expiry**: the policy's `timeout` from the gate's opening and a stage's `timeout` from its
 *   opening (`APPROVAL_EXPIRED`); `minWait` holds back a stage or an obligation that is otherwise
 *   met. `wakeAt` is the next time the result may change without a new decision.
 */
import {
  type ApprovalPolicy,
  approvalDurationMs,
  type ObligationGrant,
  type ObligationPolicy,
  policyObligations,
  type RequireNode,
  type StagePolicy,
} from "./approval-policy.js";
import { claimAt, conditionsMatch } from "./claims.js";
import { type ChangeSummary, riskTier } from "./plan-analysis.js";
import {
  MANAGED_REVIEWER_NAMESPACE,
  managedReviewerName,
  reviewerCanonicalId,
} from "./reviewer.js";
import type { DecisionRecord, PrincipalSnapshot } from "./store.js";

/** What the evaluator reads of a plan record. */
export interface ApprovalPlan {
  id: string;
  /** SHA-256 of `plan.bin`: every decision is bound to it. */
  sha256: string;
  sha?: string;
  obligationFingerprints: Readonly<Record<string, string>>;
  /** The changing instances each obligation's scope matched, as the runner reported them. */
  obligationChanges?: Readonly<Record<string, readonly string[]>>;
  /** Obligations the plan requires by id (providers, provisioner exceptions). */
  requiredObligations?: readonly string[];
  /** The runner's `ChangeSummary`; a malformed one makes the plan destructive. */
  summary?: unknown;
}

/** When the gate opened and when each stage opened, as the gate step recorded them. */
export interface GateTimes {
  openedAt: number;
  stages: Readonly<Record<string, number>>;
}

export interface CountedApproval {
  decisionId: string;
  canonicalId: string;
  actor: string;
  /** When the approval was first given (the original decision, for a carried one). */
  givenAt: number;
  carriedFrom?: { planId: string; decisionId: string };
}

export interface ObligationStatus {
  id: string;
  stage: string;
  applies: boolean;
  /** Why it does not apply. */
  dropped?: "no-changes" | "stage-not-applicable";
  changes?: readonly string[];
  fingerprint?: string;
  met: boolean;
  /** Live approvals that count (or, in a stage not yet open, are held). */
  approvals: CountedApproval[];
  rejections: { decisionId: string; canonicalId: string }[];
  minWaitUntil?: number;
}

export interface StageStatus {
  name: string;
  applies: boolean;
  openedAt?: number;
  met: boolean;
  acceptEarly: boolean;
  timeoutAt?: number;
  minWaitUntil?: number;
  obligations: ObligationStatus[];
}

export type ApprovalState =
  | "pending"
  | "met"
  | "rejected"
  | "unmeetable"
  | "expired"
  | "blocked";

export interface ApprovalEvaluation {
  state: ApprovalState;
  tier: string;
  destructive: boolean;
  stages: StageStatus[];
  /** The stage the gate should open now (its predecessors are met). */
  openNext?: string;
  /** Destructive and otherwise met, but no human approval counts. */
  humanRequired: boolean;
  rejectedBy?: { decisionId: string; canonicalId: string; obligation: string };
  /** An applicable obligation its managed reviewers' verdicts leave impossible, and who answered. */
  unmeetable?: { obligation: string; reviewers: string[] };
  expiredBy?: string;
  /** Required obligations the policy does not define (the plan can never be approved). */
  unknownRequired?: string[];
  /** The gate's own deadline. */
  expiresAt?: number;
  /** The next time the result can change without a decision. */
  wakeAt?: number;
}

export interface EvaluationInput {
  policy: ApprovalPolicy;
  plan: ApprovalPlan;
  /** The plan's decision records, in any order. */
  decisions: readonly DecisionRecord[];
  /** The plan's requester (its job's `requester.canonicalId`). */
  requester: string;
  /** Absent while the gate has not opened. */
  gate?: GateTimes;
  now: number;
}

const COUNTING_ACTORS = new Set(["human", "ai"]);

function parseSummary(summary: unknown): ChangeSummary | undefined {
  if (summary === null || typeof summary !== "object") return undefined;
  const s = summary as Record<string, unknown>;
  const numbers = [
    "create",
    "update",
    "delete",
    "replace",
    "forget",
    "read",
    "noOp",
    "changes",
    "destroyed",
  ];
  for (const key of numbers)
    if (!Number.isSafeInteger(s[key]) || (s[key] as number) < 0)
      return undefined;
  if (!Array.isArray(s.types) || !s.types.every((t) => typeof t === "string"))
    return undefined;
  return s as unknown as ChangeSummary;
}

/** The plan's tier and whether it is destructive (see the module comment). */
export function planTier(
  policy: ApprovalPolicy,
  summary: unknown,
): { tier: string; destructive: boolean } {
  const parsed = parseSummary(summary);
  if (!parsed) {
    // Fail-closed: an unreadable summary is the policy's last (catch-all) tier, and destructive.
    return { tier: policy.tiers.at(-1)?.name ?? "unknown", destructive: true };
  }
  const tier = riskTier(parsed, policy.tiers);
  return {
    tier,
    destructive: tier === "destructive" || parsed.destroyed > 0,
  };
}

function stageApplies(stage: StagePolicy, tier: string): boolean {
  const when = stage.when?.tier;
  return when === undefined || [when].flat().includes(tier);
}

function obligationApplies(
  obligation: ObligationPolicy,
  plan: ApprovalPlan,
): boolean {
  if (plan.requiredObligations?.includes(obligation.id)) return true;
  const changes = plan.obligationChanges;
  if (!changes || !Object.hasOwn(changes, obligation.id)) return true;
  return (changes[obligation.id]?.length ?? 0) > 0;
}

function grantHolds(grant: ObligationGrant, p: PrincipalSnapshot): boolean {
  if (grant.issuer !== undefined && grant.issuer !== p.issuer) return false;
  return conditionsMatch(grant, p.claims ?? {}, p.emailTrusted === true);
}

function distinctValue(
  p: PrincipalSnapshot,
  path: RequireNode["distinctBy"],
): string | undefined {
  if (path === undefined) return p.canonicalId;
  const value = claimAt(p.claims ?? {}, path);
  if (typeof value === "string" && value) return `s${value}`;
  if (typeof value === "number" && Number.isFinite(value)) return `n${value}`;
  if (typeof value === "boolean") return `b${value}`;
  return undefined;
}

/** Whether a principal could count at a counting node (actor, reviewers, grants on the path). */
function leafAccepts(
  node: RequireNode,
  p: PrincipalSnapshot,
  grants: readonly ObligationGrant[],
): boolean {
  if (p.actor === "human") {
    if (node.human === undefined && node.any === undefined) return false;
  } else if (p.actor === "ai") {
    if (node.ai === undefined && node.any === undefined) return false;
    if (!node.reviewers?.some((r) => reviewerCanonicalId(r) === p.canonicalId))
      return false;
  } else return false;
  if (!grants.every((g) => grantHolds(g, p))) return false;
  return distinctValue(p, node.distinctBy) !== undefined;
}

function eligibleIn(
  node: RequireNode,
  p: PrincipalSnapshot,
  inherited: readonly ObligationGrant[],
): boolean {
  const grants = [...inherited, ...(node.grants ?? [])];
  if (node.all_of || node.any_of)
    return [...(node.all_of ?? []), ...(node.any_of ?? [])].some((child) =>
      eligibleIn(child, p, grants),
    );
  return leafAccepts(node, p, grants);
}

/**
 * Whether a principal may decide on an obligation at all: separation of duties, a counting actor
 * and a node of the obligation's quorum it can count at.
 */
export function eligibleForObligation(
  policy: ApprovalPolicy,
  obligation: ObligationPolicy,
  principal: PrincipalSnapshot,
  requester: string,
): { ok: true } | { ok: false; reason: string } {
  if (policy.separationOfDuties && principal.canonicalId === requester)
    return {
      ok: false,
      reason: "separation of duties: the plan's requester cannot decide on it",
    };
  if (!COUNTING_ACTORS.has(principal.actor))
    return {
      ok: false,
      reason: `a ${principal.actor} principal never counts towards an obligation`,
    };
  if (!eligibleIn(obligation.require, principal, []))
    return {
      ok: false,
      reason: `not eligible for obligation ${obligation.id} (its grants, actors or reviewers)`,
    };
  return { ok: true };
}

function tally(
  list: readonly PrincipalSnapshot[],
  path: RequireNode["distinctBy"],
): number {
  const values = new Set<string>();
  for (const p of list) {
    const value = distinctValue(p, path);
    if (value !== undefined) values.add(value);
  }
  return values.size;
}

/** Whether the quorum holds for distinct live approvers, and who counted. */
function nodeMet(
  node: RequireNode,
  approvers: readonly PrincipalSnapshot[],
  inherited: readonly ObligationGrant[],
): { met: boolean; counted: PrincipalSnapshot[] } {
  const grants = [...inherited, ...(node.grants ?? [])];
  if (node.all_of) {
    const results = node.all_of.map((c) => nodeMet(c, approvers, grants));
    return {
      met: results.every((r) => r.met),
      counted: results.flatMap((r) => r.counted),
    };
  }
  if (node.any_of) {
    const results = node.any_of.map((c) => nodeMet(c, approvers, grants));
    const met = results.filter((r) => r.met);
    return {
      met: met.length > 0,
      counted: (met.length ? met : results).flatMap((r) => r.counted),
    };
  }
  const accepted = approvers.filter((p) => leafAccepts(node, p, grants));
  const humans = accepted.filter((p) => p.actor === "human");
  const ais = accepted.filter((p) => p.actor === "ai");
  const met =
    (node.human === undefined ||
      tally(humans, node.distinctBy) >= node.human) &&
    (node.ai === undefined || tally(ais, node.distinctBy) >= node.ai) &&
    (node.any === undefined || tally(accepted, node.distinctBy) >= node.any);
  return { met, counted: accepted };
}

/**
 * Whether a node can still be met. Humans, `any` counts and external AI principals may always
 * come; a managed reviewer answers once per plan, so an `ai` count can reach at most the AI
 * approvals that count now plus the named managed reviewers yet to answer. Grants and
 * `distinctBy` are assumed to admit those (it errs towards waiting).
 */
function nodeMeetable(
  node: RequireNode,
  approvers: readonly PrincipalSnapshot[],
  answered: ReadonlySet<string>,
  inherited: readonly ObligationGrant[],
): boolean {
  const grants = [...inherited, ...(node.grants ?? [])];
  if (node.all_of)
    return node.all_of.every((c) =>
      nodeMeetable(c, approvers, answered, grants),
    );
  if (node.any_of)
    return node.any_of.some((c) =>
      nodeMeetable(c, approvers, answered, grants),
    );
  if (node.ai === undefined) return true;
  const named = node.reviewers ?? [];
  if (named.some((r) => managedReviewerName(r) === undefined)) return true;
  const counting = approvers.filter(
    (p) => p.actor === "ai" && leafAccepts(node, p, grants),
  );
  const waiting = new Set(
    named.map(reviewerCanonicalId).filter((id) => !answered.has(id)),
  );
  return tally(counting, node.distinctBy) + waiting.size >= node.ai;
}

/** The managed reviewers a node names, as canonical IDs. */
function managedReviewersOf(node: RequireNode): string[] {
  return [
    ...(node.reviewers ?? [])
      .filter((r) => managedReviewerName(r) !== undefined)
      .map(reviewerCanonicalId),
    ...[...(node.all_of ?? []), ...(node.any_of ?? [])].flatMap(
      managedReviewersOf,
    ),
  ];
}

interface Live {
  decision: DecisionRecord;
  givenAt: number;
}

/** Bound to this plan: its hash and, for the obligation, its fingerprint. */
function bound(
  decision: DecisionRecord,
  plan: ApprovalPlan,
  obligation: string,
): boolean {
  return (
    decision.planId === plan.id &&
    decision.planSha256 === plan.sha256 &&
    (decision.fingerprints[obligation] ?? null) ===
      (plan.obligationFingerprints[obligation] ?? null)
  );
}

function ordered(decisions: readonly DecisionRecord[]): DecisionRecord[] {
  return [...decisions].sort((a, b) =>
    a.at !== b.at ? a.at - b.at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
}

/**
 * Each principal's live approval per obligation (the latest decision wins) and the rejections,
 * for decisions bound to the plan.
 */
function liveDecisions(
  plan: ApprovalPlan,
  decisions: readonly DecisionRecord[],
): {
  approvals: Map<string, Map<string, Live>>;
  rejections: Map<string, DecisionRecord[]>;
} {
  const approvals = new Map<string, Map<string, Live>>();
  const rejections = new Map<string, DecisionRecord[]>();
  for (const decision of ordered(decisions)) {
    // A managed reviewer's abstention is recorded and never counts, for or against (S11a).
    if (decision.decision === "abstain") continue;
    for (const obligation of new Set(decision.obligationIds)) {
      if (!bound(decision, plan, obligation)) continue;
      let byPrincipal = approvals.get(obligation);
      if (!byPrincipal) {
        byPrincipal = new Map();
        approvals.set(obligation, byPrincipal);
      }
      const who = decision.principal.canonicalId;
      if (decision.decision === "approve")
        byPrincipal.set(who, {
          decision,
          givenAt: decision.carriedFrom?.givenAt ?? decision.at,
        });
      else byPrincipal.delete(who);
      if (decision.decision === "reject")
        rejections.set(obligation, [
          ...(rejections.get(obligation) ?? []),
          decision,
        ]);
    }
  }
  return { approvals, rejections };
}

export function evaluateApproval(input: EvaluationInput): ApprovalEvaluation {
  const { policy, plan, now, gate, requester } = input;
  const { tier, destructive } = planTier(policy, plan.summary);
  const ttl = approvalDurationMs(policy.approvalTtl);
  const { approvals, rejections } = liveDecisions(plan, input.decisions);
  // Managed reviewers that gave this plan their one verdict (a carried decision is another plan's).
  const answered = new Set(
    input.decisions
      .filter(
        (d) =>
          d.planId === plan.id &&
          !d.carriedFrom &&
          d.principal.canonicalId.startsWith(MANAGED_REVIEWER_NAMESPACE),
      )
      .map((d) => d.principal.canonicalId),
  );
  const wakes: number[] = [];
  const all = policyObligations(policy);

  const known = new Set(all.map(({ obligation }) => obligation.id));
  const unknownRequired = (plan.requiredObligations ?? []).filter(
    (id) => !known.has(id),
  );

  // Applicability, and each obligation's candidate approvals (timing and TTL).
  const applies = new Map<string, boolean>();
  for (const { stage, obligation } of all)
    applies.set(
      obligation.id,
      stageApplies(stage, tier) && obligationApplies(obligation, plan),
    );
  const candidates = new Map<string, Live[]>();
  for (const { stage, obligation } of all) {
    const openedAt = gate?.stages[stage.name];
    const list: Live[] = [];
    for (const live of approvals.get(obligation.id)?.values() ?? []) {
      const expires = live.givenAt + ttl;
      if (now >= expires) continue;
      const early =
        !stage.acceptEarly &&
        !live.decision.carriedFrom &&
        openedAt !== undefined &&
        live.decision.at < openedAt;
      if (early) continue;
      if (
        eligibleForObligation(
          policy,
          obligation,
          live.decision.principal,
          requester,
        ).ok
      ) {
        list.push(live);
        wakes.push(expires);
      }
    }
    candidates.set(obligation.id, list);
  }
  // `exclusive`: a principal with approvals for several applicable obligations does not count
  // towards an exclusive one.
  const approvedBy = new Map<string, Set<string>>();
  for (const [id, list] of candidates)
    if (applies.get(id))
      for (const live of list) {
        const who = live.decision.principal.canonicalId;
        approvedBy.set(who, (approvedBy.get(who) ?? new Set()).add(id));
      }

  let rejectedBy: ApprovalEvaluation["rejectedBy"];
  let unmeetable: ApprovalEvaluation["unmeetable"];
  const stages: StageStatus[] = [];
  const countedHumans = new Set<string>();
  let previousMet = gate !== undefined;
  let openNext: string | undefined;
  let expiredBy: string | undefined;
  for (const stage of policy.stages) {
    const stageApplicable =
      stageApplies(stage, tier) &&
      stage.obligations.some((o) => applies.get(o.id));
    const openedAt = stageApplicable ? gate?.stages[stage.name] : undefined;
    const obligations: ObligationStatus[] = [];
    for (const obligation of stage.obligations) {
      const applicable = applies.get(obligation.id) === true;
      const changes = plan.obligationChanges?.[obligation.id];
      const fingerprint = plan.obligationFingerprints[obligation.id];
      const status: ObligationStatus = {
        id: obligation.id,
        stage: stage.name,
        applies: applicable,
        ...(applicable
          ? {}
          : {
              dropped: stageApplies(stage, tier)
                ? ("no-changes" as const)
                : ("stage-not-applicable" as const),
            }),
        ...(changes ? { changes: [...changes] } : {}),
        ...(fingerprint ? { fingerprint } : {}),
        met: false,
        approvals: [],
        rejections: [],
      };
      for (const rejection of rejections.get(obligation.id) ?? [])
        if (
          eligibleForObligation(
            policy,
            obligation,
            rejection.principal,
            requester,
          ).ok
        ) {
          status.rejections.push({
            decisionId: rejection.id,
            canonicalId: rejection.principal.canonicalId,
          });
          if (applicable && obligation.rejectPolicy === "end" && !rejectedBy)
            rejectedBy = {
              decisionId: rejection.id,
              canonicalId: rejection.principal.canonicalId,
              obligation: obligation.id,
            };
        }
      const approvers = (candidates.get(obligation.id) ?? []).filter((live) => {
        const set = approvedBy.get(live.decision.principal.canonicalId);
        return !(
          obligation.require.exclusive &&
          set !== undefined &&
          set.size > 1
        );
      });
      const byId = new Map(
        approvers.map((l) => [l.decision.principal.canonicalId, l]),
      );
      const result = nodeMet(
        obligation.require,
        approvers.map((l) => l.decision.principal),
        [],
      );
      if (
        applicable &&
        gate !== undefined &&
        !result.met &&
        !unmeetable &&
        !nodeMeetable(
          obligation.require,
          approvers.map((l) => l.decision.principal),
          answered,
          [],
        )
      ) {
        const counted = new Set(result.counted.map((p) => p.canonicalId));
        unmeetable = {
          obligation: obligation.id,
          reviewers: [
            ...new Set(managedReviewersOf(obligation.require)),
          ].filter((id) => answered.has(id) && !counted.has(id)),
        };
      }
      status.approvals = [
        ...new Set(result.counted.map((p) => p.canonicalId)),
      ].map((id) => {
        const live = byId.get(id) as Live;
        return {
          decisionId: live.decision.id,
          canonicalId: id,
          actor: live.decision.principal.actor,
          givenAt: live.givenAt,
          ...(live.decision.carriedFrom
            ? {
                carriedFrom: {
                  planId: live.decision.carriedFrom.planId,
                  decisionId: live.decision.carriedFrom.decisionId,
                },
              }
            : {}),
        };
      });
      if (applicable && openedAt !== undefined && result.met) {
        const until =
          obligation.minWait === undefined
            ? undefined
            : openedAt + approvalDurationMs(obligation.minWait);
        if (until !== undefined) status.minWaitUntil = until;
        if (until === undefined || now >= until) {
          status.met = true;
          for (const p of result.counted)
            if (p.actor === "human") countedHumans.add(p.canonicalId);
        } else wakes.push(until);
      }
      obligations.push(status);
    }
    const stageStatus: StageStatus = {
      name: stage.name,
      applies: stageApplicable,
      met: false,
      acceptEarly: stage.acceptEarly,
      obligations,
    };
    if (openedAt !== undefined) {
      stageStatus.openedAt = openedAt;
      if (stage.timeout !== undefined)
        stageStatus.timeoutAt = openedAt + approvalDurationMs(stage.timeout);
      if (stage.minWait !== undefined)
        stageStatus.minWaitUntil = openedAt + approvalDurationMs(stage.minWait);
    }
    if (!stageApplicable) {
      stageStatus.met = true;
      stages.push(stageStatus);
      continue;
    }
    if (openedAt === undefined) {
      if (previousMet && openNext === undefined) openNext = stage.name;
      previousMet = false;
      stages.push(stageStatus);
      continue;
    }
    const quorum = obligations.every((o) => !o.applies || o.met);
    const waited =
      stageStatus.minWaitUntil === undefined || now >= stageStatus.minWaitUntil;
    stageStatus.met = previousMet && quorum && waited;
    if (previousMet && quorum && !waited)
      wakes.push(stageStatus.minWaitUntil as number);
    if (!stageStatus.met && stageStatus.timeoutAt !== undefined) {
      if (now >= stageStatus.timeoutAt) expiredBy ??= `stage:${stage.name}`;
      else wakes.push(stageStatus.timeoutAt);
    }
    previousMet = stageStatus.met;
    stages.push(stageStatus);
  }

  const expiresAt =
    gate === undefined
      ? undefined
      : gate.openedAt + approvalDurationMs(policy.timeout);
  const allMet = gate !== undefined && previousMet;
  const anyApplies = [...applies.values()].some(Boolean);
  const humanRequired =
    allMet && destructive && anyApplies && countedHumans.size === 0;
  let state: ApprovalState;
  if (unknownRequired.length) state = "blocked";
  else if (rejectedBy) state = "rejected";
  else if (unmeetable) state = "unmeetable";
  else if (allMet && !humanRequired) state = "met";
  else if (expiresAt !== undefined && now >= expiresAt) {
    state = "expired";
    expiredBy ??= "timeout";
  } else if (expiredBy) state = "expired";
  else state = "pending";
  if (state === "pending" && expiresAt !== undefined) wakes.push(expiresAt);
  const future = wakes.filter((t) => t > now);
  return {
    state,
    tier,
    destructive,
    stages,
    ...(openNext && state === "pending" ? { openNext } : {}),
    humanRequired,
    ...(rejectedBy ? { rejectedBy } : {}),
    ...(state === "unmeetable" && unmeetable ? { unmeetable } : {}),
    ...(state === "expired" && expiredBy ? { expiredBy } : {}),
    ...(unknownRequired.length ? { unknownRequired } : {}),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(future.length && state === "pending"
      ? { wakeAt: Math.min(...future) }
      : {}),
  };
}

export type DecisionKind = DecisionRecord["decision"];

/** `ineligible`: the principal may not decide on it (separation of duties, grants, actor). */
export interface DecisionIssue {
  path: string;
  message: string;
  ineligible?: boolean;
}

/**
 * Whether a principal may record a decision on obligations of a plan now, as issues at
 * `obligations.<i>` (empty when it may). The API checks the plan's state, its hash and
 * fingerprints and the `plan:approve` scope itself.
 */
export function decisionIssues(
  input: EvaluationInput & {
    principal: PrincipalSnapshot;
    decision: DecisionKind;
    obligations: readonly string[];
  },
): DecisionIssue[] {
  const { policy, principal, decision } = input;
  const issues: DecisionIssue[] = [];
  const evaluation = evaluateApproval(input);
  const byId = new Map(
    policyObligations(policy).map((e) => [e.obligation.id, e]),
  );
  const status = new Map(
    evaluation.stages.flatMap((s) => s.obligations.map((o) => [o.id, o])),
  );
  const { approvals } = liveDecisions(input.plan, input.decisions);
  const mine = new Set(
    [...approvals]
      .filter(([, m]) => m.has(principal.canonicalId))
      .map(([id]) => id),
  );
  if (new Set(input.obligations).size !== input.obligations.length)
    issues.push({ path: "obligations", message: "lists an obligation twice" });
  for (const [i, id] of input.obligations.entries()) {
    const at = `obligations.${i}`;
    const entry = byId.get(id);
    if (!entry || !status.get(id)?.applies) {
      issues.push({
        path: at,
        message: `${id} is not an obligation this plan requires`,
      });
      continue;
    }
    if (decision === "withdraw") {
      if (!mine.has(id))
        issues.push({ path: at, message: `no approval of ${id} to withdraw` });
      continue;
    }
    const eligible = eligibleForObligation(
      policy,
      entry.obligation,
      principal,
      input.requester,
    );
    if (!eligible.ok) {
      issues.push({ path: at, message: eligible.reason, ineligible: true });
      continue;
    }
    if (decision === "approve") {
      const opened = input.gate?.stages[entry.stage.name] !== undefined;
      if (!opened && !entry.stage.acceptEarly)
        issues.push({
          path: at,
          message: `stage ${entry.stage.name} has not opened and does not accept early approvals`,
        });
      const others = new Set([...mine, ...input.obligations]);
      others.delete(id);
      const exclusiveConflict =
        (entry.obligation.require.exclusive && others.size > 0) ||
        [...others].some((o) => byId.get(o)?.obligation.require.exclusive);
      if (exclusiveConflict)
        issues.push({
          path: at,
          message:
            "an exclusive obligation: one principal cannot count towards it and another obligation",
        });
    }
  }
  return issues;
}

/**
 * Carry-over (ARCHITECTURE.md, "Carry-over"): the approvals of an earlier plan that count for a
 * new one. An approval carries for an obligation that allows it (`carryOver`), that applies to
 * the new plan, whose fingerprint is the same in both plans (and, with
 * `carryOverRequiresSameSha`, whose source version is the same), and that is still live and
 * within `approvalTtl`. The caller records each as a new decision record on the new plan
 * (records are append-only), keeping the original's time for the TTL.
 */
export function carriedApprovals(input: {
  policy: ApprovalPolicy;
  plan: ApprovalPlan;
  from: ApprovalPlan;
  decisions: readonly DecisionRecord[];
  now: number;
}): { decision: DecisionRecord; obligationIds: string[]; givenAt: number }[] {
  const { policy, plan, from, now } = input;
  const ttl = approvalDurationMs(policy.approvalTtl);
  if (from.id === plan.id) return [];
  if (
    policy.carryOverRequiresSameSha &&
    (from.sha === undefined || from.sha !== plan.sha)
  )
    return [];
  const { approvals } = liveDecisions(from, input.decisions);
  const { tier } = planTier(policy, plan.summary);
  const out = new Map<
    string,
    { decision: DecisionRecord; obligationIds: string[]; givenAt: number }
  >();
  for (const { stage, obligation } of policyObligations(policy)) {
    if (!obligation.carryOver) continue;
    if (!stageApplies(stage, tier) || !obligationApplies(obligation, plan))
      continue;
    const before = from.obligationFingerprints[obligation.id];
    if (
      before === undefined ||
      before !== plan.obligationFingerprints[obligation.id]
    )
      continue;
    for (const live of approvals.get(obligation.id)?.values() ?? []) {
      if (now >= live.givenAt + ttl) continue;
      const entry = out.get(live.decision.id) ?? {
        decision: live.decision,
        obligationIds: [],
        givenAt: live.givenAt,
      };
      entry.obligationIds.push(obligation.id);
      out.set(live.decision.id, entry);
    }
  }
  return [...out.values()];
}
