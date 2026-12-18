import { describe, expect, it } from "vitest";
import exclusion from "./fixtures/plan-exclusion.json" with { type: "json" };
import slipped from "./fixtures/plan-exclusion-slipped.json" with {
  type: "json",
};
import targeted from "./fixtures/plan-exclusion-targeted.json" with {
  type: "json",
};
import initial from "./fixtures/plan-initial.json" with { type: "json" };
import removedBlock from "./fixtures/plan-removed-block.json" with {
  type: "json",
};
import {
  analyzeProvisioners,
  type ExclusionOutcome,
  extendExclusion,
  mergeProvisionerMode,
  type ProvisionerPolicy,
  provisionerPolicySchema,
  verifyTargetedPlan,
} from "./provisioner-exclusion.js";
import { parsedFixture, plan, resource } from "./test-support/plans.js";

const EXCLUDE = provisionerPolicySchema.parse({});
const REJECT: ProvisionerPolicy = { ...EXCLUDE, mode: "reject" };

function asExclude(outcome: ExclusionOutcome) {
  if (outcome.outcome !== "exclude")
    throw new Error(`expected exclude, got ${outcome.outcome}`);
  return outcome;
}

describe("provisioner exclusion on real plans", () => {
  it("excludes offending instances and their dependents across modules", () => {
    const outcome = asExclude(
      analyzeProvisioners(parsedFixture(exclusion), EXCLUDE),
    );
    expect(outcome.targets).toEqual([
      "module.child.terraform_data.unrelated",
      "terraform_data.plain",
      "terraform_data.sensitive",
    ]);
    expect(
      outcome.excluded.map((e) => [e.address, e.action, e.reason.kind]).sort(),
    ).toEqual([
      ["module.child.terraform_data.inner", "update", "dependency"],
      ["module.child.terraform_data.late", "create", "provisioner"],
      ["terraform_data.counted[1]", "delete", "provisioner"],
      ["terraform_data.dependent", "update", "dependency"],
      ['terraform_data.each["c"]', "create", "provisioner"],
      ["terraform_data.remote", "create", "provisioner"],
      ["terraform_data.web", "replace", "provisioner"],
    ]);
    const dependent = outcome.excluded.find(
      (e) => e.address === "terraform_data.dependent",
    );
    expect(dependent?.reason).toEqual({
      kind: "dependency",
      on: ["terraform_data.web"],
    });
    expect(outcome.warnings).toContainEqual({
      kind: "output-not-updated",
      output: "output.dependent_out",
      dependsOn: ["terraform_data.web"],
    });
    expect(outcome.warnings.at(-1)).toEqual({ kind: "targeting" });
    expect(outcome.round).toBe(1);
  });
  it("accepts the targeted re-plan Terraform produced for those targets", () => {
    const outcome = asExclude(
      analyzeProvisioners(parsedFixture(exclusion), EXCLUDE),
    );
    expect(
      verifyTargetedPlan(outcome, parsedFixture(targeted), EXCLUDE),
    ).toEqual({ ok: true });
  });
  it("detects instances that slip into a targeted plan", () => {
    const outcome = asExclude(
      analyzeProvisioners(parsedFixture(exclusion), EXCLUDE),
    );
    expect(
      verifyTargetedPlan(outcome, parsedFixture(slipped), EXCLUDE),
    ).toEqual({
      ok: false,
      slipped: ["terraform_data.dependent", "terraform_data.web"],
      unexpected: [],
    });
  });
  it("rejects in reject mode", () => {
    const outcome = analyzeProvisioners(parsedFixture(exclusion), REJECT);
    expect(outcome.outcome).toBe("rejected");
    if (outcome.outcome === "rejected")
      expect(outcome.issues.map((i) => i.address).sort()).toEqual([
        "module.child.terraform_data.late",
        "terraform_data.counted[1]",
        'terraform_data.each["c"]',
        "terraform_data.remote",
        "terraform_data.web",
      ]);
  });
  it("excludes every provisioner type on an initial plan", () => {
    const outcome = asExclude(
      analyzeProvisioners(parsedFixture(initial), EXCLUDE),
    );
    const reasons = Object.fromEntries(
      outcome.excluded
        .filter((e) => e.reason.kind === "provisioner")
        .map((e) => [
          e.address,
          e.reason.kind === "provisioner" ? e.reason.types : [],
        ]),
    );
    expect(reasons["terraform_data.copy"]).toEqual(["file"]);
    expect(reasons["terraform_data.remote"]).toEqual(["remote-exec"]);
    expect(reasons["terraform_data.counted[0]"]).toEqual(["local-exec"]);
    expect(outcome.targets).toContain("terraform_data.plain");
  });
  it("refuses deletes of unconfigured resources until a source scan rules out removed-block provisioners", () => {
    const p = parsedFixture(removedBlock);
    const outcome = analyzeProvisioners(p, EXCLUDE);
    expect(outcome).toEqual({
      outcome: "rejected",
      issues: [
        {
          address: "terraform_data.gone",
          message:
            "deleting a resource that has no configuration may run a removed-block provisioner, which plan JSON does not show; refused until the source scan can rule it out",
        },
      ],
    });
    const scanned = asExclude(
      analyzeProvisioners(p, EXCLUDE, {
        removedBlockScan: { provisionerAddresses: [] },
      }),
    );
    expect(scanned.targets).toContain("terraform_data.gone");
    const flagged = analyzeProvisioners(p, EXCLUDE, {
      removedBlockScan: { provisionerAddresses: ["terraform_data.gone"] },
    });
    expect(flagged.outcome).toBe("rejected");
  });
});

describe("provisioner exclusion rules", () => {
  const root = {
    resources: [
      resource("aws_instance.web", { provisioners: ["local-exec"] }),
      resource("aws_eip.ip", { references: ["aws_instance.web.id"] }),
      resource("aws_s3_bucket.b"),
    ],
  };
  it("is clean when no prohibited provisioner would run", () => {
    const p = plan(
      [
        { address: "aws_instance.web", actions: ["update"] },
        { address: "aws_s3_bucket.b", actions: ["create"] },
      ],
      root,
    );
    expect(analyzeProvisioners(p, EXCLUDE)).toEqual({
      outcome: "clean",
      requiredObligations: [],
    });
  });
  it("reports no applicable changes when everything is excluded", () => {
    const p = plan(
      [
        { address: "aws_instance.web", actions: ["create"] },
        { address: "aws_eip.ip", actions: ["create"] },
      ],
      root,
    );
    const outcome = analyzeProvisioners(p, EXCLUDE);
    expect(outcome.outcome).toBe("no-applicable-changes");
  });
  it("honours admin exceptions by exact address and type, with their obligation", () => {
    const p = plan(
      [
        { address: "aws_instance.web", actions: ["create"] },
        { address: "aws_s3_bucket.b", actions: ["create"] },
      ],
      root,
    );
    const policy = provisionerPolicySchema.parse({
      allow: [
        {
          address: "aws_instance.web",
          types: ["local-exec"],
          requireObligation: "security",
        },
      ],
    });
    expect(analyzeProvisioners(p, policy)).toEqual({
      outcome: "clean",
      requiredObligations: ["security"],
    });
    const wrongType = provisionerPolicySchema.parse({
      allow: [{ address: "aws_instance.web", types: ["file"] }],
    });
    expect(analyzeProvisioners(p, wrongType).outcome).toBe("exclude");
    const instanceAddress = provisionerPolicySchema.parse({
      allow: [{ address: "aws_instance.web[0]", types: ["local-exec"] }],
    });
    expect(analyzeProvisioners(p, instanceAddress).outcome).toBe("exclude");
  });
  it("widens, then converges or gives up, when verification finds a slipped instance", () => {
    const p = plan(
      [
        { address: "aws_instance.web", actions: ["create"] },
        { address: "aws_s3_bucket.b", actions: ["create"] },
        { address: "aws_s3_bucket.c", actions: ["create"] },
      ],
      { resources: [...root.resources, resource("aws_s3_bucket.c")] },
    );
    const first = asExclude(analyzeProvisioners(p, EXCLUDE));
    expect(first.targets).toEqual(["aws_s3_bucket.b", "aws_s3_bucket.c"]);
    // Pretend a dependency the graph cannot see pulled aws_instance.web in.
    const second = extendExclusion(p, first, {
      ok: false,
      slipped: ["aws_instance.web"],
      unexpected: [],
    });
    expect(second.outcome).toBe("no-applicable-changes");
    if (second.outcome === "no-applicable-changes") {
      expect(second.round).toBe(2);
      expect(
        second.excluded
          .filter((e) => e.reason.kind === "widened")
          .map((e) => e.address),
      ).toEqual(["aws_s3_bucket.b", "aws_s3_bucket.c"]);
    }
    expect(
      extendExclusion(
        p,
        { ...first, round: 3 },
        { ok: false, slipped: ["aws_instance.web"], unexpected: [] },
      ).outcome,
    ).toBe("rejected");
    expect(
      extendExclusion(p, first, {
        ok: false,
        slipped: [],
        unexpected: ["aws_sqs_queue.q"],
      }).outcome,
    ).toBe("rejected");
  });
  it("only lets a request tighten the mode", () => {
    expect(mergeProvisionerMode("exclude", "reject")).toEqual({
      mode: "reject",
      issues: [],
    });
    expect(mergeProvisionerMode("exclude", undefined)).toEqual({
      mode: "exclude",
      issues: [],
    });
    const relaxed = mergeProvisionerMode("reject", "exclude");
    expect(relaxed.mode).toBe("reject");
    expect(relaxed.issues[0]?.path).toBe("provisioners.mode");
  });
});
