import { describe, expect, it } from "vitest";
import { requestInit } from "./api.ts";
import type {
  Approval,
  ChangeView,
  DecisionView,
  JobView,
  Json,
} from "./api-types.ts";
import {
  abstainedReviewers,
  checksOf,
  countdown,
  decidableObligations,
  decisionBody,
  excludedOf,
  groupByModule,
  groupByObligation,
  parseRoute,
  reviewSummary,
  routePath,
  slotStatus,
  timeline,
  withdrawableObligations,
} from "./model.ts";

const change = (
  address: string,
  module: string,
  obligations: string[] = [],
): ChangeView => ({
  address,
  module,
  mode: "managed",
  type: "aws_s3_bucket",
  name: "b",
  provider: "aws",
  kind: "update",
  actions: ["update"],
  before: null,
  after: null,
  obligations,
});

const job: JobView = {
  id: "j1",
  stack: "net",
  kind: "plan",
  phase: "plan",
  status: "AWAITING_APPROVAL",
  version: 3,
  submittedAt: 1000,
  updatedAt: 5000,
  requester: { canonicalId: "gha:repo/1", issuer: "i", actor: "workload" },
  gate: { openedAt: 4000, stages: { owners: 4000 } },
};
const approval: Approval = {
  plan: {
    id: "p1",
    stack: "net",
    jobId: "j1",
    state: "valid",
    current: true,
    sha256: "a".repeat(64),
    fingerprint: "f",
    obligationFingerprints: { platform: "fp1" },
  },
  job,
  evaluation: {
    state: "pending",
    tier: "standard",
    destructive: false,
    humanRequired: false,
    stages: [
      {
        name: "owners",
        applies: true,
        openedAt: 4000,
        met: false,
        acceptEarly: false,
        obligations: [
          {
            id: "platform",
            stage: "owners",
            applies: true,
            met: false,
            approvals: [],
            rejections: [],
          },
          {
            id: "dba",
            stage: "owners",
            applies: false,
            met: false,
            approvals: [],
            rejections: [],
          },
        ],
      },
      {
        name: "cab",
        applies: true,
        met: false,
        acceptEarly: false,
        obligations: [
          {
            id: "cab",
            stage: "cab",
            applies: true,
            met: false,
            approvals: [],
            rejections: [],
          },
        ],
      },
    ],
  },
  decisions: [],
  eligibleObligations: ["platform", "dba", "cab"],
  credentials: [],
};

describe("the dashboard's view-model", () => {
  it("parses and renders routes, refusing anything else", () => {
    for (const path of [
      "/",
      "/queue",
      "/stacks/net",
      "/stacks/net/audit",
      "/jobs/j-1",
      "/plans/p.1",
    ])
      expect(routePath(parseRoute(path))).toBe(path);
    expect(parseRoute("/stacks/../x").page).toBe("not-found");
    expect(parseRoute("/stacks/net/").page).toBe("stack");
  });
  it("groups changes by module (root first) and by obligation (unmatched last)", () => {
    const list = [
      change("a", "module.z"),
      change("b", ""),
      change("c", "module.a", ["sec", "platform"]),
    ];
    expect(groupByModule(list).map(([m]) => m)).toEqual([
      "",
      "module.a",
      "module.z",
    ]);
    expect(groupByObligation(list).map(([o, l]) => [o, l.length])).toEqual([
      ["platform", 1],
      ["sec", 1],
      ["(none)", 2],
    ]);
  });
  it("counts down and tells a slot's usable time", () => {
    expect(countdown(10_000, 0)).toBe("0m 10s");
    expect(countdown(3_725_000, 0)).toBe("1h 02m");
    expect(countdown(0, 1)).toBe("expired");
    const slot = {
      slot: "prod",
      mode: "direct",
      accountId: "1",
      minRemainingMs: 600_000,
      supplied: true,
    };
    expect(slotStatus({ ...slot, supplied: false }, 0).label).toBe("empty");
    expect(slotStatus({ ...slot, expiresAt: 700_000 }, 0)).toEqual({
      label: "usable for 1m 40s (expires in 11m 40s)",
      urgent: true,
    });
    expect(slotStatus({ ...slot, expiresAt: 500_000 }, 0).label).toBe(
      "too short to arm",
    );
  });
  it("binds a decision to the displayed hash and fingerprints, only for open applicable obligations", () => {
    expect(decidableObligations(approval)).toEqual(["platform"]);
    // Only obligations the viewer may decide on (a reviewer's is not a human's).
    expect(
      decidableObligations({ ...approval, eligibleObligations: ["dba"] }),
    ).toEqual([]);
    expect(
      decidableObligations({ ...approval, eligibleObligations: undefined }),
    ).toEqual([]);
    expect(
      decidableObligations({ ...approval, job: { ...job, status: "ARMED" } }),
    ).toEqual([]);
    // Withdrawal only names an obligation the viewer has approved.
    expect(withdrawableObligations(approval, "email:bob@example.com")).toEqual(
      [],
    );
    const approved: Approval = structuredClone(approval);
    approved.evaluation?.stages[0]?.obligations[0]?.approvals.push({
      decisionId: "d1",
      canonicalId: "email:bob@example.com",
      actor: "human",
      givenAt: 5000,
    });
    expect(withdrawableObligations(approved, "email:bob@example.com")).toEqual([
      "platform",
    ]);
    expect(withdrawableObligations(approved, undefined)).toEqual([]);
    expect(
      decisionBody(approval, "approve", ["platform", "other"], "ok"),
    ).toEqual({
      decision: "approve",
      obligations: ["platform", "other"],
      planSha256: "a".repeat(64),
      fingerprints: { platform: "fp1", other: null },
      comment: "ok",
    });
  });
  it("builds the timeline and reads checks and excluded changes from a report", () => {
    expect(
      timeline({ ...job, outcome: { reason: "x" } }, [
        { at: 2000, step: "init", message: "m" },
      ]).map((e) => e.label),
    ).toEqual([
      "submitted",
      "init",
      "approval gate opened",
      "stage owners opened",
      "AWAITING_APPROVAL",
    ]);
    const report: Json = {
      checks: [{ path: "providers", passed: true, message: "ok" }, { bad: 1 }],
      plan: {
        exclusion: {
          excluded: [
            {
              address: "null_resource.x",
              action: "create",
              reason: "provisioner",
            },
          ],
        },
      },
    };
    expect(checksOf(report)).toEqual([
      { path: "providers", passed: true, message: "ok" },
    ]);
    expect(excludedOf(report)).toEqual([
      { address: "null_resource.x", action: "create", reason: "provisioner" },
    ]);
    expect(checksOf(null)).toEqual([]);
  });
  it("sends writes with the CSRF header and a JSON body, never credentials but the session's", () => {
    expect(requestInit("POST", {})).toMatchObject({
      credentials: "same-origin",
      headers: { "x-seifert-csrf": "1", "content-type": "application/json" },
      body: "{}",
    });
    expect(requestInit("GET").headers).not.toHaveProperty("x-seifert-csrf");
  });
});

describe("managed reviewers' verdicts (S11a)", () => {
  const verdict = (
    decision: "approve" | "reject" | "abstain",
    extra: Record<string, unknown> = {},
  ) => ({
    id: `r-${decision}`,
    at: 50,
    decision,
    obligations: ["ai-review"],
    principal: {
      canonicalId: "reviewer:planreview",
      issuer: "seifert:reviewer",
      actor: "ai",
    },
    review: {
      reviewer: "planreview",
      risk: "high",
      rationale: "Deletes the database.",
      findings: [
        {
          severity: "high",
          address: "aws_db_instance.main",
          message: "deleted",
        },
      ],
      ...extra,
    },
  });
  it("marks a verdict as an AI's, and an abstention as never counting", () => {
    expect(reviewSummary(verdict("reject"))).toBe(
      "AI reviewer planreview rejected, risk high, 1 finding",
    );
    expect(
      reviewSummary(
        verdict("abstain", { findings: [], abstain: { reason: "timeout" } }),
      ),
    ).toBe(
      "AI reviewer planreview abstained (timeout; never counts), risk high",
    );
    expect(
      reviewSummary(
        verdict("abstain", {
          findings: [],
          risk: "low",
          abstain: { reason: "reviewer" },
        }),
      ),
    ).toBe("AI reviewer planreview abstained (never counts), risk low");
    expect(
      reviewSummary({ ...verdict("approve"), review: undefined }),
    ).toBeUndefined();
  });
  it("names the reviewers whose abstention leaves an obligation waiting", () => {
    const withDecisions = (d: DecisionView[]) => ({
      ...approval,
      decisions: d,
    });
    expect(
      abstainedReviewers(withDecisions([verdict("abstain")]), "ai-review"),
    ).toEqual(["reviewer:planreview"]);
    expect(
      abstainedReviewers(withDecisions([verdict("abstain")]), "owners"),
    ).toEqual([]);
    expect(
      abstainedReviewers(withDecisions([verdict("reject")]), "ai-review"),
    ).toEqual([]);
  });
  it("puts the request and the verdict on the job's timeline", () => {
    const gated = {
      ...job,
      gate: {
        openedAt: 10,
        stages: { owners: 11 },
        reviews: { planreview: { at: 12, expiresAt: 3_600_012, sentAt: 13 } },
      },
    };
    const entries = timeline(
      gated,
      [],
      [verdict("approve", { risk: "low", findings: [] })],
    );
    expect(entries.map((e) => e.label)).toEqual(
      expect.arrayContaining([
        "AI review requested",
        "AI review request accepted",
        "AI reviewer planreview approved, risk low",
      ]),
    );
    expect(entries.find((e) => e.label.startsWith("AI reviewer"))?.detail).toBe(
      "Deletes the database.",
    );
  });
});
