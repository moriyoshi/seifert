/**
 * The dashboard's view-model: pure functions of what the BFF returns, kept out of the
 * components so they are tested without a DOM (vitest, Node).
 */
import type {
  Approval,
  ChangeView,
  CredentialSlotView,
  DecisionView,
  JobView,
  Json,
  ProgressEntry,
} from "./api-types.ts";

/** The SPA's routes (History API paths; the BFF serves the shell for every one). */
export type Route =
  | { page: "stacks" }
  | { page: "stack"; stack: string }
  | { page: "audit"; stack: string }
  | { page: "job"; jobId: string }
  | { page: "plan"; planId: string }
  | { page: "queue" }
  | { page: "not-found"; path: string };

const NAME = "[A-Za-z0-9][A-Za-z0-9._-]{0,127}";
export function parseRoute(path: string): Route {
  const clean = path.replace(/\/+$/, "") || "/";
  if (clean === "/" || clean === "/stacks") return { page: "stacks" };
  if (clean === "/queue") return { page: "queue" };
  let m = new RegExp(`^/stacks/(${NAME})$`).exec(clean);
  if (m) return { page: "stack", stack: m[1] as string };
  m = new RegExp(`^/stacks/(${NAME})/audit$`).exec(clean);
  if (m) return { page: "audit", stack: m[1] as string };
  m = new RegExp(`^/jobs/(${NAME})$`).exec(clean);
  if (m) return { page: "job", jobId: m[1] as string };
  m = new RegExp(`^/plans/(${NAME})$`).exec(clean);
  if (m) return { page: "plan", planId: m[1] as string };
  return { page: "not-found", path };
}
export function routePath(route: Route): string {
  switch (route.page) {
    case "stacks":
      return "/";
    case "queue":
      return "/queue";
    case "stack":
      return `/stacks/${encodeURIComponent(route.stack)}`;
    case "audit":
      return `/stacks/${encodeURIComponent(route.stack)}/audit`;
    case "job":
      return `/jobs/${encodeURIComponent(route.jobId)}`;
    case "plan":
      return `/plans/${encodeURIComponent(route.planId)}`;
    case "not-found":
      return route.path;
  }
}

/** Changes grouped by module (the root module first), in plan order within each. */
export function groupByModule(
  changes: readonly ChangeView[],
): [string, ChangeView[]][] {
  const groups = new Map<string, ChangeView[]>();
  for (const change of changes) {
    const list = groups.get(change.module) ?? [];
    list.push(change);
    groups.set(change.module, list);
  }
  return [...groups].sort(([a], [b]) =>
    a === "" ? -1 : b === "" ? 1 : a < b ? -1 : a > b ? 1 : 0,
  );
}

/** Changes grouped by the obligations whose scope matched them; `(none)` for the rest. */
export function groupByObligation(
  changes: readonly ChangeView[],
): [string, ChangeView[]][] {
  const groups = new Map<string, ChangeView[]>();
  for (const change of changes)
    for (const id of change.obligations.length
      ? change.obligations
      : ["(none)"]) {
      const list = groups.get(id) ?? [];
      list.push(change);
      groups.set(id, list);
    }
  return [...groups].sort(([a], [b]) =>
    a === "(none)" ? 1 : b === "(none)" ? -1 : a < b ? -1 : 1,
  );
}

/** `1h 02m`, `4m 05s`, `expired`: the time left until `at`. */
export function countdown(at: number, now: number): string {
  const left = Math.floor((at - now) / 1000);
  if (left <= 0) return "expired";
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}h ${pad(m)}m` : `${m}m ${pad(s)}s`;
}

/** A slot's state and, when it holds credentials, the time until they can no longer arm. */
export function slotStatus(
  slot: CredentialSlotView,
  now: number,
): { label: string; urgent: boolean } {
  if (!slot.supplied || slot.expiresAt === undefined)
    return { label: "empty", urgent: false };
  const usable = slot.expiresAt - slot.minRemainingMs;
  if (usable <= now) return { label: "too short to arm", urgent: true };
  return {
    label: `usable for ${countdown(usable, now)} (expires in ${countdown(slot.expiresAt, now)})`,
    urgent: usable - now < 15 * 60_000,
  };
}

/**
 * The obligations a decision can name: applicable ones of open stages (or accepting early) that
 * the viewer may decide on (a managed reviewer's obligation is not a human's to tick).
 */
export function decidableObligations(approval: Approval): string[] {
  const evaluation = approval.evaluation;
  if (!evaluation || approval.job.status !== "AWAITING_APPROVAL") return [];
  const eligible = new Set(approval.eligibleObligations ?? []);
  return evaluation.stages
    .filter(
      (stage) =>
        stage.applies && (stage.openedAt !== undefined || stage.acceptEarly),
    )
    .flatMap((stage) =>
      stage.obligations
        .filter((o) => o.applies && eligible.has(o.id))
        .map((o) => o.id),
    );
}

/**
 * The managed reviewers that abstained on an unmet obligation: each gives one verdict per plan,
 * so the obligation waits for nothing more from them (a re-plan asks again).
 */
export function abstainedReviewers(
  approval: Approval,
  obligation: string,
): string[] {
  return approval.decisions
    .filter(
      (d) =>
        d.decision === "abstain" &&
        d.review !== undefined &&
        d.obligations.includes(obligation),
    )
    .map((d) => d.principal.canonicalId);
}

/** The decidable obligations the viewer has a standing approval on (what a withdrawal can name). */
export function withdrawableObligations(
  approval: Approval,
  viewer: string | undefined,
): string[] {
  if (viewer === undefined) return [];
  const open = new Set(decidableObligations(approval));
  return (approval.evaluation?.stages ?? [])
    .flatMap((stage) => stage.obligations)
    .filter(
      (o) =>
        open.has(o.id) && o.approvals.some((a) => a.canonicalId === viewer),
    )
    .map((o) => o.id);
}

export interface DecisionBody {
  decision: "approve" | "reject" | "withdraw";
  obligations: string[];
  planSha256: string;
  fingerprints: Record<string, string | null>;
  comment?: string;
}
/**
 * The decision request, bound to what the page displayed: the plan's hash and the fingerprint of
 * every named obligation as shown (`null` for one the plan has none for). The BFF refuses it if
 * either changed since.
 */
export function decisionBody(
  approval: Approval,
  decision: DecisionBody["decision"],
  obligations: readonly string[],
  comment?: string,
): DecisionBody {
  return {
    decision,
    obligations: [...obligations],
    planSha256: approval.plan.sha256,
    fingerprints: Object.fromEntries(
      obligations.map((id) => [
        id,
        approval.plan.obligationFingerprints[id] ?? null,
      ]),
    ),
    ...(comment ? { comment } : {}),
  };
}

export interface TimelineEntry {
  at: number;
  label: string;
  detail?: string;
}
/** The job's timeline: submission, the gate's openings, the runner's progress, its outcome. */
/**
 * A managed reviewer's verdict as the pages show it (S11a): always marked as an AI's, the
 * abstention's reason spelled out, and a reminder that an abstention never counts.
 */
export function reviewSummary(decision: DecisionView): string | undefined {
  const review = decision.review;
  if (!review) return undefined;
  const verdict =
    decision.decision === "abstain"
      ? // `reviewer`: the reviewer chose to; any other reason is Seifert's and is named.
        `abstained (${review.abstain && review.abstain.reason !== "reviewer" ? `${review.abstain.reason}; ` : ""}never counts)`
      : decision.decision === "approve"
        ? "approved"
        : decision.decision === "reject"
          ? "rejected"
          : decision.decision;
  return `AI reviewer ${review.reviewer} ${verdict}, risk ${review.risk}${review.findings.length ? `, ${review.findings.length} finding${review.findings.length === 1 ? "" : "s"}` : ""}`;
}

export function timeline(
  job: JobView,
  progress: readonly ProgressEntry[],
  /** The plan's decisions, for managed reviewers' verdicts (S11a). */
  decisions: readonly DecisionView[] = [],
): TimelineEntry[] {
  const entries: TimelineEntry[] = [
    {
      at: job.submittedAt,
      label: "submitted",
      detail: `${job.kind} by ${job.requester.canonicalId}`,
    },
  ];
  for (const p of progress)
    entries.push({ at: p.at, label: p.step, detail: p.message });
  if (job.gate) {
    entries.push({ at: job.gate.openedAt, label: "approval gate opened" });
    for (const [stage, at] of Object.entries(job.gate.stages))
      entries.push({ at, label: `stage ${stage} opened` });
    for (const [reviewer, review] of Object.entries(job.gate.reviews ?? {})) {
      entries.push({
        at: review.at,
        label: "AI review requested",
        detail: `${reviewer}, verdict due by ${new Date(review.expiresAt).toISOString()}`,
      });
      if (review.sentAt !== undefined)
        entries.push({
          at: review.sentAt,
          label: "AI review request accepted",
          detail: reviewer,
        });
    }
  }
  for (const decision of decisions) {
    const summary = reviewSummary(decision);
    if (summary)
      entries.push({
        at: decision.at,
        label: summary,
        detail: decision.review?.rationale,
      });
  }
  if (job.cancelRequested)
    entries.push({
      at: job.cancelRequested.at,
      label: "cancel requested",
      detail: job.cancelRequested.by,
    });
  if (job.outcome)
    entries.push({
      at: job.updatedAt,
      label: job.status,
      detail: job.outcome.message ?? job.outcome.reason,
    });
  return entries.sort((a, b) => a.at - b.at);
}

function asObject(value: Json | undefined): Record<string, Json> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : undefined;
}
/** The checks of a runner report (`{ path, passed, message }`). */
export function checksOf(
  report: Json | undefined,
): { path: string; passed: boolean; message: string }[] {
  const checks = asObject(report)?.checks;
  if (!Array.isArray(checks)) return [];
  return checks.flatMap((check) => {
    const c = asObject(check);
    return c && typeof c.path === "string" && typeof c.passed === "boolean"
      ? [
          {
            path: c.path,
            passed: c.passed,
            message: typeof c.message === "string" ? c.message : "",
          },
        ]
      : [];
  });
}
/** The changes provisioner exclusion left out of the plan (`plan.exclusion.excluded`). */
export function excludedOf(
  report: Json | undefined,
): { address: string; action: string; reason: string }[] {
  const excluded = asObject(
    asObject(asObject(report)?.plan)?.exclusion,
  )?.excluded;
  if (!Array.isArray(excluded)) return [];
  return excluded.flatMap((entry) => {
    const e = asObject(entry);
    return e && typeof e.address === "string"
      ? [
          {
            address: e.address,
            action: String(e.action ?? ""),
            reason:
              typeof e.reason === "string"
                ? e.reason
                : JSON.stringify(e.reason),
          },
        ]
      : [];
  });
}

export const TERMINAL = new Set([
  "SUCCEEDED",
  "FAILED",
  "PRECONDITION_FAILED",
  "TIMED_OUT",
  "CANCELLED",
  "STALE",
  "REJECTED",
  "APPROVAL_EXPIRED",
  "CREDENTIALS_EXPIRED",
  "NO_APPLICABLE_CHANGES",
]);

/** A compact one-line summary of a plan's change counts. */
export function summaryLine(summary: Json | undefined): string {
  const s = asObject(summary);
  if (!s) return "";
  return ["create", "update", "replace", "delete"]
    .map((k) => (typeof s[k] === "number" && s[k] ? `${s[k]} ${k}` : ""))
    .filter(Boolean)
    .join(", ");
}

/** Render a masked value for display (pretty JSON). */
export function show(value: Json): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
