/**
 * Managed reviews on the store (S11a): which obligations a reviewer's verdict covers, recording
 * a verdict (or an abstention) as the reviewer's one decision on a plan, and accepting a signed
 * verdict delivered to the API. The workflow (the gate's `no-verdict`, the Review step's
 * delivery failures) and the API (verdicts) share them.
 */
import {
  type ApprovalPolicy,
  policyManagedReviewers,
} from "./approval-policy.js";
import { type ApprovalEvaluation, evaluateApproval } from "./approvals.js";
import type { Clock } from "./ports.js";
import { claimedAttempt, verifyVerdict } from "./review-protocol.js";
import {
  managedReviewerId,
  type ReviewOutcome,
  reviewDecisionId,
  reviewerPrincipal,
  type VerdictKeys,
} from "./reviewer.js";
import type { Scheduler } from "./scheduler.js";
import type { StackEntryView } from "./stack-registry.js";
import type { DecisionRecord, GateRecord, JobRecord, Store } from "./store.js";

/** The applicable obligations of an open stage naming a reviewer that it has no counted approval for. */
export function reviewObligations(
  name: string,
  policy: ApprovalPolicy,
  evaluation: ApprovalEvaluation,
  gate: GateRecord | undefined,
): string[] {
  const named = policyManagedReviewers(policy).get(name);
  if (!named || gate?.stages[named.stage] === undefined) return [];
  const id = managedReviewerId(name);
  return evaluation.stages
    .flatMap((stage) => stage.obligations)
    .filter(
      (o) =>
        named.obligations.includes(o.id) &&
        o.applies &&
        !o.approvals.some((a) => a.canonicalId === id),
    )
    .map((o) => o.id);
}

export interface ManagedReviewDeps {
  store: Store;
  scheduler: Pick<Scheduler, "recordDecision">;
  clock: Clock;
  stacks: (name: string) => StackEntryView | undefined;
}

/**
 * Record a reviewer's outcome as its one decision on the job's plan: `approve` and `reject` count
 * under the policy's rules, `abstain` is recorded with its reason and never counts. The first one
 * wins (`exists` for any later one); `none` when the reviewer no longer covers an obligation.
 */
export async function recordManagedReview(
  deps: ManagedReviewDeps,
  job: JobRecord,
  name: string,
  outcome: ReviewOutcome,
): Promise<"recorded" | "exists" | "none"> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const plan = job.planId ? await deps.store.getPlan(job.planId) : null;
    const stack = deps.stacks(job.stack);
    if (!plan || !stack || stack.approval === "none") return "none";
    const id = await reviewDecisionId(plan.id, name);
    if (await deps.store.getDecision(id)) return "exists";
    const current = (await deps.store.getJob(job.id)) ?? job;
    const evaluation = evaluateApproval({
      policy: stack.approval,
      plan,
      decisions: await deps.store.listDecisions(plan.id),
      requester: job.requester.canonicalId,
      ...(current.gate ? { gate: current.gate } : {}),
      now: deps.clock.now(),
    });
    const ids = reviewObligations(
      name,
      stack.approval,
      evaluation,
      current.gate,
    );
    if (ids.length === 0) return "none";
    const { verdict } = outcome;
    const decision: DecisionRecord = {
      id,
      planId: plan.id,
      stack: plan.stack,
      at: deps.clock.now(),
      decision: verdict.decision,
      obligationIds: [...ids],
      principal: reviewerPrincipal(name),
      planSha256: plan.sha256,
      fingerprints: Object.fromEntries(
        ids.flatMap((o) => {
          const fingerprint = plan.obligationFingerprints[o];
          return fingerprint === undefined ? [] : [[o, fingerprint]];
        }),
      ),
      review: {
        reviewer: name,
        risk: verdict.risk,
        rationale: verdict.rationale,
        findings: structuredClone(verdict.findings),
        ...(outcome.abstain ? { abstain: { ...outcome.abstain } } : {}),
      },
    };
    const recorded = await deps.scheduler.recordDecision(
      decision,
      plan.version,
    );
    if (recorded.ok) return "recorded";
    if (recorded.reason === "exists") return "exists";
    if (recorded.reason !== "conflict")
      throw new Error(`review: ${recorded.message}`);
  }
  throw new Error(`review: plan ${job.planId} kept changing`);
}

const ctEqual = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

export type VerdictAcceptance =
  /** The verdict (or the abstention its checks came to) is the reviewer's decision now. */
  | { status: "recorded"; outcome: ReviewOutcome; job: JobRecord }
  /** No such attempt: an unknown plan, reviewer or attempt key, or no request sent. Nothing recorded. */
  | { status: "unknown" }
  /** The reviewer has a decision on this plan already (a replay, or a later verdict). */
  | { status: "decided" }
  /** The plan no longer takes decisions. */
  | { status: "closed"; message: string };

/**
 * Accept a verdict delivered to the API (`POST /v1/plans/{planId}/reviews/{reviewer}`, no Bearer
 * token: the reviewer's signature is the authentication). The attempt key the verdict claims must
 * be the outstanding attempt's (a secret only the reviewer was sent), else nothing is recorded.
 * Then the verdict is checked ({@link verifyVerdict}) and recorded, as itself or as the abstention
 * its checks came to: an unsigned, wrongly signed, mismatched or late verdict of a known attempt
 * uses up the reviewer's one decision. A second delivery is `decided`.
 */
export async function acceptVerdict(
  deps: ManagedReviewDeps,
  input: {
    planId: string;
    reviewer: string;
    jws: unknown;
    keys: VerdictKeys | undefined;
  },
): Promise<VerdictAcceptance> {
  const plan = await deps.store.getPlan(input.planId);
  const job = plan ? await deps.store.getJob(plan.jobId) : null;
  const attempt = job?.gate?.reviews?.[input.reviewer];
  const claimed = claimedAttempt(input.jws);
  if (
    !plan ||
    !job ||
    !attempt?.bundleDigest ||
    !input.keys ||
    claimed === undefined ||
    !ctEqual(claimed, attempt.attempt)
  )
    return { status: "unknown" };
  if (
    await deps.store.getDecision(
      await reviewDecisionId(plan.id, input.reviewer),
    )
  )
    return { status: "decided" };
  if (job.status !== "AWAITING_APPROVAL")
    return {
      status: "closed",
      message: `plan ${plan.id} no longer takes decisions: its job is ${job.status}`,
    };
  const outcome = await verifyVerdict(input.jws, {
    keys: input.keys,
    expected: {
      planId: plan.id,
      reviewer: input.reviewer,
      attemptKey: attempt.attempt,
      bundleDigest: attempt.bundleDigest,
    },
    now: deps.clock.now(),
    requestedAt: attempt.at,
    expiresAt: attempt.expiresAt,
  });
  const recorded = await recordManagedReview(
    deps,
    job,
    input.reviewer,
    outcome,
  );
  if (recorded === "exists") return { status: "decided" };
  if (recorded === "none")
    return {
      status: "closed",
      message: `reviewer ${input.reviewer} covers no open obligation of plan ${plan.id}`,
    };
  return { status: "recorded", outcome, job };
}
