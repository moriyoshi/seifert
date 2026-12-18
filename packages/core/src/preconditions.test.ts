import { describe, expect, it } from "vitest";
import {
  evaluatePlanPreconditions,
  mergePreconditions,
  preconditionsSchema,
} from "./preconditions.js";
import { plan } from "./test-support/plans.js";

describe("preconditions", () => {
  it("parses strictly", () => {
    expect(
      preconditionsSchema.safeParse({ plan: { maxDestroy: 0 } }).success,
    ).toBe(true);
    expect(
      preconditionsSchema.safeParse({ plan: { maxDestory: 0 } }).success,
    ).toBe(false);
    expect(
      preconditionsSchema.safeParse({
        plan: { deny: [{ actions: ["delete"] }] },
      }).success,
    ).toBe(false);
    expect(
      preconditionsSchema.safeParse({
        plan: { allowedModules: ['module.a["x"]'] },
      }).success,
    ).toBe(false);
  });
  it("merges strictest-wins and reports loosening", () => {
    const { merged, issues } = mergePreconditions(
      {
        allowedRefs: ["refs/heads/main", "refs/heads/release"],
        requiredJobTags: ["team"],
        plan: {
          maxDestroy: 2,
          maxChanges: 10,
          deny: [{ type: "aws_db_instance", actions: ["delete"] }],
          allowedModules: ["module.app"],
          expectNoChanges: true,
        },
      },
      {
        allowedRefs: ["refs/heads/main", "refs/heads/feature"],
        requiredJobTags: ["ticket"],
        plan: {
          maxDestroy: 5,
          maxChanges: 3,
          maxReplace: 1,
          deny: [
            { type: "aws_db_instance", actions: ["delete"] },
            { address: "aws_s3_bucket.logs" },
          ],
          allowedModules: ["module.app.module.db", "root"],
          expectNoChanges: false,
        },
      },
    );
    expect(merged).toEqual({
      allowedRefs: ["refs/heads/main"],
      requiredJobTags: ["team", "ticket"],
      plan: {
        maxDestroy: 2,
        maxReplace: 1,
        maxChanges: 3,
        deny: [
          { type: "aws_db_instance", actions: ["delete"] },
          { address: "aws_s3_bucket.logs" },
        ],
        allowedModules: ["module.app.module.db"],
        expectNoChanges: true,
      },
    });
    expect(issues.map((i) => i.path)).toEqual([
      "preconditions.allowedRefs",
      "preconditions.plan.maxDestroy",
      "preconditions.plan.allowedModules",
      "preconditions.plan.expectNoChanges",
    ]);
  });
  it("lets a request set limits the stack leaves open", () => {
    const { merged, issues } = mergePreconditions(
      {},
      { plan: { maxDestroy: 0 } },
    );
    expect(merged).toEqual({ plan: { maxDestroy: 0 } });
    expect(issues).toEqual([]);
    expect(
      mergePreconditions({ plan: { maxChanges: 1 } }, undefined).merged,
    ).toEqual({
      plan: { maxChanges: 1 },
    });
  });
  it("evaluates plan-phase checks with path-named results", () => {
    const p = plan([
      { address: "aws_db_instance.main", actions: ["delete"] },
      { address: "aws_instance.web", actions: ["delete", "create"] },
      { address: "module.app.aws_s3_bucket.a", actions: ["create"] },
      { address: "aws_s3_bucket.same", actions: ["no-op"] },
    ]);
    const { passed, results } = evaluatePlanPreconditions(p, {
      maxDestroy: 1,
      maxReplace: 1,
      maxChanges: 3,
      deny: [
        { type: "aws_db_instance", actions: ["delete"] },
        { address: "module.app.aws_s3_bucket.a", actions: ["update"] },
      ],
      allowedModules: ["module.app"],
      expectNoChanges: true,
    });
    expect(passed).toBe(false);
    expect(results.map((r) => [r.path, r.passed, r.addresses])).toEqual([
      [
        "preconditions.plan.maxDestroy",
        false,
        ["aws_db_instance.main", "aws_instance.web"],
      ],
      ["preconditions.plan.maxReplace", true, []],
      ["preconditions.plan.maxChanges", true, []],
      ["preconditions.plan.deny[0]", false, ["aws_db_instance.main"]],
      ["preconditions.plan.deny[1]", true, []],
      [
        "preconditions.plan.allowedModules",
        false,
        ["aws_db_instance.main", "aws_instance.web"],
      ],
      [
        "preconditions.plan.expectNoChanges",
        false,
        [
          "aws_db_instance.main",
          "aws_instance.web",
          "module.app.aws_s3_bucket.a",
        ],
      ],
    ]);
    expect(results[0]?.message).toBe(
      "2 destroyed instances (deletes and replaces) exceed the limit of 1",
    );
    expect(evaluatePlanPreconditions(p, undefined)).toEqual({
      passed: true,
      results: [],
    });
  });
});
