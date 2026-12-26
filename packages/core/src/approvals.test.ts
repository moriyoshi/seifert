import { describe, expect, it } from "vitest";
import {
  type ApprovalPolicy,
  type ApprovalPolicyInput,
  approvalPolicySchema,
} from "./approval-policy.js";
import {
  type ApprovalPlan,
  carriedApprovals,
  decisionIssues,
  type EvaluationInput,
  evaluateApproval,
} from "./approvals.js";
import { conditionsMatch } from "./claims.js";
import { reviewerPrincipal } from "./reviewer.js";
import type { DecisionRecord, PrincipalSnapshot } from "./store.js";

const H = 3_600_000;
const policyOf = (input: ApprovalPolicyInput): ApprovalPolicy =>
  approvalPolicySchema.parse(input);
const issuesOf = (input: unknown) => {
  const result = approvalPolicySchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((i) => i.path.join("."));
};

const summary = (destroyed = 0) => ({
  create: 1,
  update: 0,
  delete: destroyed,
  replace: 0,
  forget: 0,
  read: 0,
  noOp: 0,
  changes: 1 + destroyed,
  destroyed,
  types: ["aws_s3_bucket"],
});

function plan(over: Partial<ApprovalPlan> = {}): ApprovalPlan {
  return {
    id: "p1",
    sha256: "a".repeat(64),
    sha: "c".repeat(40),
    obligationFingerprints: {
      platform: "hmac-sha256:01",
      security: "hmac-sha256:02",
      ai: "hmac-sha256:03",
      cab: "hmac-sha256:04",
    },
    obligationChanges: {
      platform: ["aws_s3_bucket.a"],
      security: ["aws_iam_role.r"],
      ai: ["aws_s3_bucket.a"],
      cab: ["aws_s3_bucket.a"],
    },
    summary: summary(),
    ...over,
  };
}

function human(
  id: string,
  groups: string[] = [],
  extra = {},
): PrincipalSnapshot {
  return {
    kind: "oidc",
    issuer: "https://idp.example",
    subject: id,
    canonicalId: `email:${id}@example.com`,
    actor: "human",
    claims: { groups, ...extra },
  };
}
const ai = (id: string): PrincipalSnapshot => ({
  kind: "oidc",
  issuer: "https://agents.example",
  subject: id,
  canonicalId: `agent:${id}`,
  actor: "ai",
  claims: {},
});

let seq = 0;
function decide(
  principal: PrincipalSnapshot,
  obligations: string[],
  at: number,
  decision: DecisionRecord["decision"] = "approve",
  p: ApprovalPlan = plan(),
): DecisionRecord {
  seq += 1;
  return {
    id: `d${String(seq).padStart(6, "0")}`,
    planId: p.id,
    stack: "net",
    at,
    decision,
    obligationIds: obligations,
    principal,
    planSha256: p.sha256,
    fingerprints: Object.fromEntries(
      obligations.map((o) => [o, p.obligationFingerprints[o] as string]),
    ),
  };
}

const REQUESTER = "email:req@example.com";
const oneStage = policyOf({
  stages: [
    {
      name: "owners",
      obligations: [
        {
          id: "platform",
          scope: "all",
          require: {
            human: 1,
            grants: [{ claim: "groups", value: "platform" }],
          },
        },
      ],
    },
  ],
});

function evaluate(over: Partial<EvaluationInput>) {
  return evaluateApproval({
    policy: oneStage,
    plan: plan(),
    decisions: [],
    requester: REQUESTER,
    gate: { openedAt: 0, stages: { owners: 0 } },
    now: 10,
    ...over,
  });
}

describe("approval policy schema", () => {
  it("names the path of each unsupported or inconsistent setting", () => {
    expect(
      issuesOf({
        replanOnStale: true,
        stages: [
          {
            name: "a",
            when: { tier: "nope" },
            obligations: [
              { id: "x", scope: "all", require: { ai: 1 } },
              {
                id: "x",
                scope: "all",
                require: { any: 1, reviewers: ["plan-reviewer"] },
              },
              {
                id: "y",
                scope: "all",
                require: { all_of: [{ human: 1, exclusive: true }] },
              },
              {
                id: "z",
                scope: "all",
                require: { human: 1, all_of: [{ human: 1 }] },
              },
            ],
          },
        ],
      }),
    ).toEqual([
      "replanOnStale",
      "stages.0.when.tier",
      "stages.0.obligations.0.require.ai",
      "stages.0.obligations.1.id",
      "stages.0.obligations.1.require.reviewers.0",
      "stages.0.obligations.2.require.all_of.0.exclusive",
      "stages.0.obligations.3.require",
    ]);
    expect(
      issuesOf({
        stages: [
          {
            name: "a",
            obligations: [
              {
                id: "x",
                scope: "all",
                require: { ai: 1, reviewers: ["agent:r"] },
              },
            ],
          },
        ],
      }),
    ).toEqual(["stages"]);
    expect(issuesOf({ holdLeaseDuringApproval: true, stages: [] })).toContain(
      "",
    );
    expect(
      issuesOf({
        stages: [
          {
            name: "a",
            obligations: [
              {
                id: "x",
                scope: "all",
                require: {
                  human: 1,
                  grants: [{ claim: "__proto__", value: "x" }],
                },
              },
            ],
          },
        ],
      }),
    ).toEqual(["stages.0.obligations.0.require.grants.0.claim"]);
  });
  it("defaults timeout, TTL, separation of duties and the two tiers", () => {
    expect(oneStage).toMatchObject({
      timeout: "48h",
      approvalTtl: "7d",
      separationOfDuties: true,
      replanOnStale: false,
      tiers: [{ name: "standard" }, { name: "destructive" }],
    });
  });
});

describe("evaluateApproval", () => {
  it("waits, then is met by an eligible human; the requester never counts", () => {
    expect(evaluate({}).state).toBe("pending");
    const requester = { ...human("req", ["platform"]), canonicalId: REQUESTER };
    expect(
      evaluate({ decisions: [decide(requester, ["platform"], 5)] }).state,
    ).toBe("pending");
    const met = evaluate({
      decisions: [decide(human("alice", ["platform"]), ["platform"], 5)],
    });
    expect(met.state).toBe("met");
    expect(met.stages[0]?.obligations[0]?.approvals).toMatchObject([
      { canonicalId: "email:alice@example.com", actor: "human" },
    ]);
    // Without the obligation's grant, alice does not count.
    expect(
      evaluate({ decisions: [decide(human("bob"), ["platform"], 5)] }).state,
    ).toBe("pending");
  });

  it("never counts workload or unknown principals", () => {
    for (const actor of ["workload", "unknown"] as const)
      expect(
        evaluate({
          decisions: [
            decide({ ...human("w", ["platform"]), actor }, ["platform"], 5),
          ],
        }).state,
      ).toBe("pending");
  });

  it("drops obligations whose scope matched nothing, keeps required and unreported ones", () => {
    const policy = policyOf({
      stages: [
        {
          name: "owners",
          obligations: [
            { id: "platform", scope: "all", require: { human: 1 } },
            {
              id: "security",
              scope: { types: ["aws_iam_role"] },
              require: { human: 1 },
            },
          ],
        },
      ],
    });
    const p = plan({ obligationChanges: { platform: ["a"], security: [] } });
    const result = evaluate({
      policy,
      plan: p,
      decisions: [decide(human("a"), ["platform"], 5, "approve", p)],
    });
    expect(result.state).toBe("met");
    expect(result.stages[0]?.obligations[1]).toMatchObject({
      applies: false,
      dropped: "no-changes",
    });
    const required = { ...p, requiredObligations: ["security"] };
    expect(
      evaluate({
        policy,
        plan: required,
        decisions: [decide(human("a"), ["platform"], 5, "approve", required)],
      }).state,
    ).toBe("pending");
    const unreported = plan({ obligationChanges: { platform: ["a"] } });
    expect(
      evaluate({
        policy,
        plan: unreported,
        decisions: [decide(human("a"), ["platform"], 5, "approve", unreported)],
      }).state,
    ).toBe("pending");
    expect(
      evaluate({ plan: plan({ requiredObligations: ["ghost"] }) }).state,
    ).toBe("blocked");
  });

  it("counts distinct principals, distinctBy a claim, all_of and any_of", () => {
    const policy = policyOf({
      stages: [
        {
          name: "dba",
          obligations: [
            {
              id: "platform",
              scope: "all",
              require: { human: 2, distinctBy: "team" },
            },
          ],
        },
      ],
    });
    const gate = { openedAt: 0, stages: { dba: 0 } };
    const a = human("a", [], { team: "x" });
    const b = human("b", [], { team: "x" });
    const c = human("c", [], { team: "y" });
    const d = human("d");
    const run = (decisions: DecisionRecord[]) =>
      evaluate({ policy, gate, decisions }).state;
    expect(run([decide(a, ["platform"], 1), decide(a, ["platform"], 2)])).toBe(
      "pending",
    );
    expect(run([decide(a, ["platform"], 1), decide(b, ["platform"], 2)])).toBe(
      "pending",
    );
    expect(run([decide(a, ["platform"], 1), decide(d, ["platform"], 2)])).toBe(
      "pending",
    );
    expect(run([decide(a, ["platform"], 1), decide(c, ["platform"], 2)])).toBe(
      "met",
    );
    const combined = policyOf({
      stages: [
        {
          name: "s",
          obligations: [
            {
              id: "platform",
              scope: "all",
              require: {
                any_of: [
                  { human: 1, grants: [{ claim: "groups", value: "sre" }] },
                  {
                    all_of: [
                      { human: 1, grants: [{ claim: "groups", value: "dev" }] },
                      { ai: 1, reviewers: ["agent:r"] },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const g = { openedAt: 0, stages: { s: 0 } };
    const run2 = (decisions: DecisionRecord[]) =>
      evaluate({ policy: combined, gate: g, decisions }).state;
    expect(run2([decide(human("s", ["sre"]), ["platform"], 1)])).toBe("met");
    expect(run2([decide(human("v", ["dev"]), ["platform"], 1)])).toBe(
      "pending",
    );
    expect(
      run2([
        decide(human("v", ["dev"]), ["platform"], 1),
        decide(ai("r"), ["platform"], 2),
      ]),
    ).toBe("met");
    // An AI that is not listed does not count.
    expect(
      run2([
        decide(human("v", ["dev"]), ["platform"], 1),
        decide(ai("other"), ["platform"], 2),
      ]),
    ).toBe("pending");
  });

  it("never lets an AI be the only approver of a destructive plan", () => {
    const policy = policyOf({
      stages: [
        {
          name: "s",
          obligations: [
            {
              id: "ai",
              scope: "all",
              require: { any: 1, reviewers: ["agent:r"] },
            },
          ],
        },
      ],
    });
    const gate = { openedAt: 0, stages: { s: 0 } };
    expect(
      evaluate({ policy, gate, decisions: [decide(ai("r"), ["ai"], 1)] }).state,
    ).toBe("met");
    const destructive = plan({ summary: summary(1) });
    const result = evaluate({
      policy,
      gate,
      plan: destructive,
      decisions: [decide(ai("r"), ["ai"], 1, "approve", destructive)],
    });
    expect(result).toMatchObject({
      state: "pending",
      destructive: true,
      humanRequired: true,
    });
    expect(
      evaluate({
        policy,
        gate,
        plan: destructive,
        decisions: [
          decide(ai("r"), ["ai"], 1, "approve", destructive),
          decide(human("h"), ["ai"], 2, "approve", destructive),
        ],
      }).state,
    ).toBe("met");
    // A malformed summary is destructive (fail-closed).
    expect(evaluate({ plan: plan({ summary: { x: 1 } }) }).destructive).toBe(
      true,
    );
  });

  it("ends on a rejection unless rejectPolicy is count; withdrawals end approvals", () => {
    const alice = human("alice", ["platform"]);
    const bob = human("bob", ["platform"]);
    const rejected = evaluate({
      decisions: [
        decide(alice, ["platform"], 1),
        decide(bob, ["platform"], 2, "reject"),
      ],
    });
    expect(rejected).toMatchObject({
      state: "rejected",
      rejectedBy: {
        canonicalId: "email:bob@example.com",
        obligation: "platform",
      },
    });
    // A rejection from someone not eligible does not count.
    expect(
      evaluate({
        decisions: [
          decide(alice, ["platform"], 1),
          decide(human("x"), ["platform"], 2, "reject"),
        ],
      }).state,
    ).toBe("met");
    const counting = policyOf({
      stages: [
        {
          name: "owners",
          obligations: [
            {
              id: "platform",
              scope: "all",
              rejectPolicy: "count",
              require: { human: 1 },
            },
          ],
        },
      ],
    });
    expect(
      evaluate({
        policy: counting,
        decisions: [
          decide(alice, ["platform"], 1),
          decide(bob, ["platform"], 2, "reject"),
        ],
      }).state,
    ).toBe("met");
    expect(
      evaluate({
        decisions: [
          decide(alice, ["platform"], 1),
          decide(alice, ["platform"], 2, "withdraw"),
        ],
      }).state,
    ).toBe("pending");
  });

  it("ends at once when the managed reviewers' verdicts leave an obligation unmeetable", () => {
    const a = reviewerPrincipal("alpha");
    const b = reviewerPrincipal("beta");
    const reviewed = (require: object) =>
      policyOf({
        stages: [
          {
            name: "owners",
            obligations: [
              { id: "ai", scope: "all", require },
              { id: "platform", scope: "all", require: { human: 1 } },
            ],
          },
        ],
      });
    const one = reviewed({ ai: 1, reviewers: ["alpha"] });
    expect(
      evaluate({ policy: one, decisions: [decide(a, ["ai"], 1, "abstain")] }),
    ).toMatchObject({
      state: "unmeetable",
      unmeetable: { obligation: "ai", reviewers: ["reviewer:alpha"] },
    });
    // Before the gate opens nothing ends; and an unanswered reviewer may still approve.
    expect(
      evaluate({
        policy: one,
        gate: undefined,
        decisions: [decide(a, ["ai"], 1, "abstain")],
      }).state,
    ).toBe("pending");
    expect(evaluate({ policy: one }).state).toBe("pending");
    // One of two named reviewers abstaining leaves the other; both answering without approving does not.
    const either = reviewed({ ai: 1, reviewers: ["alpha", "beta"] });
    expect(
      evaluate({ policy: either, decisions: [decide(a, ["ai"], 1, "abstain")] })
        .state,
    ).toBe("pending");
    expect(
      evaluate({
        policy: either,
        decisions: [
          decide(a, ["ai"], 1, "abstain"),
          decide(b, ["ai"], 2, "abstain"),
        ],
      }).unmeetable?.reviewers,
    ).toEqual(["reviewer:alpha", "reviewer:beta"]);
    // Two needed: one approval and one abstention cannot reach it.
    const both = reviewed({ ai: 2, reviewers: ["alpha", "beta"] });
    expect(
      evaluate({
        policy: both,
        decisions: [
          decide(a, ["ai"], 1, "approve"),
          decide(b, ["ai"], 2, "abstain"),
        ],
      }).unmeetable,
    ).toEqual({ obligation: "ai", reviewers: ["reviewer:beta"] });
    // A rejection counted (rejectPolicy: count) uses up the reviewer's verdict too.
    const counting = policyOf({
      stages: [
        {
          name: "owners",
          obligations: [
            {
              id: "ai",
              scope: "all",
              rejectPolicy: "count",
              require: { ai: 1, reviewers: ["alpha"] },
            },
            { id: "platform", scope: "all", require: { human: 1 } },
          ],
        },
      ],
    });
    expect(
      evaluate({
        policy: counting,
        decisions: [decide(a, ["ai"], 1, "reject")],
      }).state,
    ).toBe("unmeetable");
    // Humans, `any` counts and external AI principals can still come.
    for (const require of [
      { any: 1, reviewers: ["alpha"] },
      { any_of: [{ ai: 1, reviewers: ["alpha"] }, { human: 1 }] },
      { ai: 1, reviewers: ["alpha", "agent:r"] },
    ])
      expect(
        evaluate({
          policy: reviewed(require),
          decisions: [decide(a, ["ai"], 1, "abstain")],
        }).state,
      ).toBe("pending");
    // all_of needs every part: an unmeetable one ends it.
    expect(
      evaluate({
        policy: reviewed({
          all_of: [{ ai: 1, reviewers: ["alpha"] }, { human: 1 }],
        }),
        decisions: [decide(a, ["ai"], 1, "abstain")],
      }).state,
    ).toBe("unmeetable");
    // A rejection that ends the plan is reported as one.
    expect(
      evaluate({
        policy: one,
        decisions: [decide(a, ["ai"], 1, "reject")],
      }).state,
    ).toBe("rejected");
    // A verdict carried from an earlier plan does not use up this plan's.
    const carried = {
      ...decide(a, ["ai"], 1, "abstain"),
      carriedFrom: { planId: "p0", decisionId: "d0", givenAt: 1 },
    };
    expect(evaluate({ policy: one, decisions: [carried] }).state).toBe(
      "pending",
    );
  });

  it("ignores decisions bound to another plan hash or fingerprint", () => {
    const alice = human("alice", ["platform"]);
    const wrongHash = {
      ...decide(alice, ["platform"], 1),
      planSha256: "b".repeat(64),
    };
    const wrongPrint = {
      ...decide(alice, ["platform"], 1),
      fingerprints: { platform: "hmac-sha256:ff" },
    };
    expect(evaluate({ decisions: [wrongHash] }).state).toBe("pending");
    expect(evaluate({ decisions: [wrongPrint] }).state).toBe("pending");
  });

  it("opens stages in order, honours acceptEarly, minWait and the timeouts", () => {
    const policy = policyOf({
      timeout: "10h",
      stages: [
        {
          name: "first",
          obligations: [
            { id: "platform", scope: "all", require: { human: 1 } },
          ],
        },
        {
          name: "second",
          timeout: "2h",
          minWait: "1h",
          obligations: [
            { id: "security", scope: "all", require: { human: 1 } },
          ],
        },
        {
          name: "cab",
          when: { tier: "destructive" },
          obligations: [{ id: "cab", scope: "all", require: { human: 1 } }],
        },
      ],
    });
    const a = human("a");
    const b = human("b");
    expect(evaluate({ policy, gate: undefined })).toMatchObject({
      state: "pending",
    });
    const opened = evaluate({ policy, gate: { openedAt: 0, stages: {} } });
    expect(opened.openNext).toBe("first");
    const first = { openedAt: 0, stages: { first: 0 } };
    // An approval of a stage not yet open (no acceptEarly) does not count once it opens.
    const early = decide(b, ["security"], 1);
    const afterFirst = evaluate({
      policy,
      gate: first,
      decisions: [decide(a, ["platform"], 2), early],
      now: 3,
    });
    expect(afterFirst.openNext).toBe("second");
    const second = { openedAt: 0, stages: { first: 0, second: 4 } };
    expect(
      evaluate({
        policy,
        gate: second,
        decisions: [decide(a, ["platform"], 2), early],
        now: 5,
      }).state,
    ).toBe("pending");
    const late = decide(b, ["security"], 6);
    const waiting = evaluate({
      policy,
      gate: second,
      decisions: [decide(a, ["platform"], 2), late],
      now: 7,
    });
    expect(waiting).toMatchObject({ state: "pending", wakeAt: 4 + H });
    expect(
      evaluate({
        policy,
        gate: second,
        decisions: [decide(a, ["platform"], 2), late],
        now: 4 + H,
      }).state,
    ).toBe("met");
    // The destructive tier's stage applies only to destructive plans.
    const destructive = plan({ summary: summary(1) });
    expect(
      evaluate({
        policy,
        plan: destructive,
        gate: second,
        decisions: [
          decide(a, ["platform"], 2, "approve", destructive),
          decide(b, ["security"], 6, "approve", destructive),
        ],
        now: 4 + H,
      }).openNext,
    ).toBe("cab");
    expect(evaluate({ policy, gate: second, now: 4 + 2 * H })).toMatchObject({
      state: "expired",
      expiredBy: "stage:second",
    });
    expect(evaluate({ policy, gate: first, now: 10 * H })).toMatchObject({
      state: "expired",
      expiredBy: "timeout",
    });
    const acceptEarly = policyOf({
      stages: [
        {
          name: "first",
          obligations: [
            { id: "platform", scope: "all", require: { human: 1 } },
          ],
        },
        {
          name: "second",
          acceptEarly: true,
          obligations: [
            { id: "security", scope: "all", require: { human: 1 } },
          ],
        },
      ],
    });
    expect(
      evaluate({
        policy: acceptEarly,
        gate: second,
        decisions: [decide(a, ["platform"], 2), early],
        now: 5,
      }).state,
    ).toBe("met");
  });

  it("expires approvals after approvalTtl", () => {
    const policy = policyOf({ ...oneStageInput(), approvalTtl: "1h" });
    const d = decide(human("a", ["platform"]), ["platform"], 0);
    expect(evaluate({ policy, decisions: [d], now: H - 1 }).state).toBe("met");
    expect(evaluate({ policy, decisions: [d], now: H }).state).toBe("pending");
  });

  it("keeps a principal of an exclusive obligation from counting twice", () => {
    const policy = policyOf({
      stages: [
        {
          name: "s",
          obligations: [
            {
              id: "platform",
              scope: "all",
              require: { human: 1, exclusive: true },
            },
            { id: "security", scope: "all", require: { human: 1 } },
          ],
        },
      ],
    });
    const gate = { openedAt: 0, stages: { s: 0 } };
    const a = human("a");
    const b = human("b");
    expect(
      evaluate({
        policy,
        gate,
        decisions: [decide(a, ["platform", "security"], 1)],
      }).state,
    ).toBe("pending");
    expect(
      evaluate({
        policy,
        gate,
        decisions: [decide(a, ["platform"], 1), decide(b, ["security"], 2)],
      }).state,
    ).toBe("met");
    expect(
      decisionIssues({
        policy,
        plan: plan(),
        decisions: [decide(a, ["platform"], 1)],
        requester: REQUESTER,
        gate,
        now: 3,
        principal: a,
        decision: "approve",
        obligations: ["security"],
      }).map((i) => i.path),
    ).toEqual(["obligations.0"]);
  });
});

function oneStageInput(): ApprovalPolicyInput {
  return {
    stages: [
      {
        name: "owners",
        obligations: [
          {
            id: "platform",
            scope: "all",
            require: {
              human: 1,
              grants: [{ claim: "groups", value: "platform" }],
            },
          },
        ],
      },
    ],
  };
}

describe("decisionIssues", () => {
  const base = {
    policy: oneStage,
    plan: plan(),
    decisions: [],
    requester: REQUESTER,
    gate: { openedAt: 0, stages: { owners: 0 } },
    now: 5,
  };
  it("refuses the requester, the ineligible, unknown obligations and empty withdrawals", () => {
    const requester = { ...human("r", ["platform"]), canonicalId: REQUESTER };
    expect(
      decisionIssues({
        ...base,
        principal: requester,
        decision: "approve",
        obligations: ["platform"],
      })[0]?.message,
    ).toMatch(/separation of duties/);
    expect(
      decisionIssues({
        ...base,
        principal: human("x"),
        decision: "reject",
        obligations: ["platform", "ghost"],
      }).map((i) => i.path),
    ).toEqual(["obligations.0", "obligations.1"]);
    expect(
      decisionIssues({
        ...base,
        principal: human("x", ["platform"]),
        decision: "withdraw",
        obligations: ["platform"],
      })[0]?.message,
    ).toMatch(/no approval/);
    expect(
      decisionIssues({
        ...base,
        gate: { openedAt: 0, stages: {} },
        principal: human("x", ["platform"]),
        decision: "approve",
        obligations: ["platform"],
      })[0]?.message,
    ).toMatch(/has not opened/);
    expect(
      decisionIssues({
        ...base,
        principal: human("x", ["platform"]),
        decision: "approve",
        obligations: ["platform"],
      }),
    ).toEqual([]);
  });
});

describe("carriedApprovals", () => {
  const policy = policyOf({
    stages: [
      {
        name: "s",
        obligations: [
          { id: "platform", scope: "all", require: { human: 1 } },
          { id: "security", scope: "all", require: { human: 1 } },
          { id: "ai", scope: "all", carryOver: false, require: { human: 1 } },
        ],
      },
    ],
  });
  const old = plan({ id: "old" });
  const next = plan({
    id: "new",
    sha256: "e".repeat(64),
    obligationFingerprints: {
      platform: "hmac-sha256:01",
      security: "hmac-sha256:99",
      ai: "hmac-sha256:03",
    },
  });
  it("carries approvals of unchanged obligations that allow it", () => {
    const a = human("a");
    const d = decide(a, ["platform", "security", "ai"], 10, "approve", old);
    const carried = carriedApprovals({
      policy,
      plan: next,
      from: old,
      decisions: [d],
      now: 20,
    });
    expect(carried).toEqual([
      { decision: d, obligationIds: ["platform"], givenAt: 10 },
    ]);
    const withdrawn = carriedApprovals({
      policy,
      plan: next,
      from: old,
      decisions: [d, decide(a, ["platform"], 11, "withdraw", old)],
      now: 20,
    });
    expect(withdrawn).toEqual([]);
    expect(
      carriedApprovals({
        policy: { ...policy, carryOverRequiresSameSha: true },
        plan: { ...next, sha: "d".repeat(40) },
        from: old,
        decisions: [d],
        now: 20,
      }),
    ).toEqual([]);
    // A carried approval keeps its original time for the TTL.
    const link: DecisionRecord = {
      ...decide(a, ["platform"], 30, "approve", next),
      carriedFrom: { planId: "old", decisionId: d.id, givenAt: 10 },
    };
    const result = evaluateApproval({
      policy: { ...policy, approvalTtl: "1h" },
      plan: {
        ...next,
        obligationChanges: { platform: ["x"], security: [], ai: [] },
      },
      decisions: [link],
      requester: REQUESTER,
      gate: { openedAt: 25, stages: { s: 25 } },
      now: 10 + H,
    });
    expect(result.state).toBe("pending");
  });
});

/** A small deterministic PRNG for the property tests (mulberry32). */
function prng(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

describe("evaluator properties", () => {
  const policy = policyOf({
    stages: [
      {
        name: "owners",
        obligations: [
          {
            id: "platform",
            scope: "all",
            require: {
              human: 2,
              grants: [{ claim: "groups", value: "platform" }],
            },
          },
          {
            id: "ai",
            scope: "all",
            require: { any: 1, reviewers: ["agent:r1", "agent:r2"] },
          },
        ],
      },
    ],
  });
  const gate = { openedAt: 0, stages: { owners: 0 } };
  const pool: PrincipalSnapshot[] = [
    human("a", ["platform"]),
    human("b", ["platform"]),
    human("c", ["platform", "x"]),
    human("d"),
    ai("r1"),
    ai("r2"),
    ai("r3"),
    { ...human("w", ["platform"]), actor: "workload" },
  ];
  const randomDecisions = (rand: () => number, p: ApprovalPlan, n: number) =>
    Array.from({ length: n }, (_, i) => {
      const who = pool[Math.floor(rand() * pool.length)] as PrincipalSnapshot;
      const kinds = [
        "approve",
        "approve",
        "approve",
        "withdraw",
        "reject",
      ] as const;
      const kind = kinds[Math.floor(rand() * kinds.length)] ?? "approve";
      const obligations =
        rand() < 0.5
          ? ["platform"]
          : rand() < 0.5
            ? ["ai"]
            : ["platform", "ai"];
      return decide(who, obligations, 1 + i, kind, p);
    });

  it("is independent of the order of its input and ignores foreign decisions", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = prng(seed);
      const p = plan({ summary: summary(rand() < 0.5 ? 1 : 0) });
      const decisions = randomDecisions(rand, p, Math.floor(rand() * 8));
      const reference = evaluateApproval({
        policy,
        plan: p,
        decisions,
        requester: REQUESTER,
        gate,
        now: 100,
      });
      const shuffled = [...decisions].sort(() => rand() - 0.5);
      const foreign = randomDecisions(
        rand,
        { ...p, sha256: "f".repeat(64) },
        4,
      );
      const noise = [
        ...shuffled,
        ...foreign,
        ...randomDecisions(rand, { ...p, id: "other" }, 3),
      ];
      expect(
        evaluateApproval({
          policy,
          plan: p,
          decisions: noise,
          requester: REQUESTER,
          gate,
          now: 100,
        }),
      ).toEqual(reference);
    }
  });

  it("never counts the requester, workloads or unlisted AIs, and never lets AIs alone arm a destructive plan", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = prng(seed * 7919);
      const destructive = rand() < 0.5;
      const p = plan({ summary: summary(destructive ? 1 : 0) });
      const decisions = randomDecisions(rand, p, Math.floor(rand() * 8));
      const input = {
        policy,
        plan: p,
        requester: REQUESTER,
        gate,
        now: 100,
      };
      const reference = evaluateApproval({ ...input, decisions });
      const requester = {
        ...human("req", ["platform"]),
        canonicalId: REQUESTER,
      };
      const extra = [
        decide(requester, ["platform", "ai"], 50, "approve", p),
        decide(
          pool[7] as PrincipalSnapshot,
          ["platform", "ai"],
          51,
          "approve",
          p,
        ),
        decide(ai("r3"), ["platform", "ai"], 52, "approve", p),
      ];
      // Approvals that never count change nothing (rejections from them neither).
      const approvalsOnly = decisions.filter((d) => d.decision === "approve");
      expect(
        evaluateApproval({ ...input, decisions: [...approvalsOnly, ...extra] })
          .state,
      ).toBe(evaluateApproval({ ...input, decisions: approvalsOnly }).state);
      const counted = reference.stages
        .flatMap((s) => s.obligations)
        .flatMap((o) => (o.met ? o.approvals : []));
      if (reference.state === "met" && destructive)
        expect(counted.some((a) => a.actor === "human")).toBe(true);
      for (const a of counted) expect(["human", "ai"]).toContain(a.actor);
      expect(counted.map((a) => a.canonicalId)).not.toContain(REQUESTER);
    }
  });

  it("is monotonic in approvals of eligible principals (no exclusive obligation)", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = prng(seed * 104729);
      const p = plan();
      const approvals = randomDecisions(rand, p, Math.floor(rand() * 6)).filter(
        (d) => d.decision === "approve",
      );
      const input = { policy, plan: p, requester: REQUESTER, gate, now: 100 };
      const before = evaluateApproval({ ...input, decisions: approvals }).state;
      const more = [
        ...approvals,
        decide(
          pool[Math.floor(rand() * 3)] as PrincipalSnapshot,
          ["platform", "ai"],
          90,
          "approve",
          p,
        ),
      ];
      const after = evaluateApproval({ ...input, decisions: more }).state;
      if (before === "met") expect(after).toBe("met");
    }
  });
});

describe("grant matcher fuzz", () => {
  /** A straightforward reference of `conditionsMatch` for single top-level claims. */
  function reference(
    claim: string,
    value: string | number | boolean,
    claims: Record<string, unknown>,
  ): boolean {
    if (!Object.hasOwn(claims, claim)) return false;
    const actual = claims[claim];
    if (claim === "email") return false;
    return Array.isArray(actual) ? actual.includes(value) : actual === value;
  }
  it("matches exactly and type-strictly, and never through the prototype", () => {
    const keys = [
      "groups",
      "team",
      "__proto__",
      "constructor",
      "toString",
      "sub",
    ];
    const values = ["a", "b", "1", 1, true, "true", 0, false];
    for (let seed = 1; seed <= 500; seed++) {
      const rand = prng(seed * 31);
      const pick = <T>(list: readonly T[]) =>
        list[Math.floor(rand() * list.length)] as T;
      const pairs: string[] = [];
      for (let i = 0; i < 4; i++) {
        const v = rand() < 0.3 ? [pick(values), pick(values)] : pick(values);
        pairs.push(`${JSON.stringify(pick(keys))}:${JSON.stringify(v)}`);
      }
      // JSON.parse makes `__proto__` an own data property, as a token's claims would.
      const claims = JSON.parse(`{${pairs.join(",")}}`) as Record<
        string,
        unknown
      >;
      const claim = pick(keys);
      const value = pick(values);
      expect(conditionsMatch({ claim, value }, claims, false)).toBe(
        reference(claim, value, claims),
      );
    }
  });
});
