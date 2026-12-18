import { describe, expect, it } from "vitest";
import initial from "./fixtures/plan-initial.json" with { type: "json" };
import removedBlock from "./fixtures/plan-removed-block.json" with {
  type: "json",
};
import { changeConfigAddress, parsePlan } from "./plan-schema.js";
import { planJson } from "./test-support/plans.js";

describe("plan JSON schema", () => {
  it("parses real Terraform 1.15.8 plans", () => {
    for (const fixture of [initial, removedBlock]) {
      const parsed = parsePlan(fixture);
      expect(parsed.ok).toBe(true);
    }
    const parsed = parsePlan(removedBlock);
    if (!parsed.ok) throw new Error("unreachable");
    const child =
      parsed.plan.configuration.root_module.module_calls.get("child");
    expect(child?.module.resources.map((r) => r.address)).toEqual([
      "terraform_data.inner",
      "terraform_data.late",
      "terraform_data.unrelated",
    ]);
    const web = parsed.plan.configuration.root_module.resources.find(
      (r) => r.name === "web",
    );
    expect(web?.provisioners?.map((p) => p.type)).toEqual(["local-exec"]);
    const inner = parsed.plan.resource_changes.find(
      (c) => c.address === "module.child.terraform_data.inner",
    );
    expect(inner && changeConfigAddress(inner)).toBe(
      "module.child.terraform_data.inner",
    );
  });
  it("refuses unknown format versions and errored plans", () => {
    const future = { ...planJson([]), format_version: "1.3" };
    const parsed = parsePlan(future);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues[0]?.path).toBe("format_version");
    expect(parsePlan({ ...planJson([]), errored: true }).ok).toBe(false);
    expect(parsePlan({ ...planJson([]), format_version: "2.0" }).ok).toBe(
      false,
    );
  });
  it("refuses unknown action combinations and inconsistent addresses", () => {
    const bad = planJson([{ address: "aws_s3_bucket.a", actions: ["create"] }]);
    const changes = bad.resource_changes as Record<string, unknown>[];
    (changes[0]?.change as Record<string, unknown>).actions = [
      "update",
      "create",
    ];
    const parsed = parsePlan(bad);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok)
      expect(parsed.issues[0]?.path).toBe("resource_changes[0].change.actions");
    const wrong = planJson([
      { address: "aws_s3_bucket.a", actions: ["create"] },
    ]);
    (wrong.resource_changes as Record<string, unknown>[])[0] = {
      ...(wrong.resource_changes as Record<string, unknown>[])[0],
      name: "b",
    };
    expect(parsePlan(wrong).ok).toBe(false);
    const duplicate = planJson([
      { address: "aws_s3_bucket.a", actions: ["create"] },
      { address: "aws_s3_bucket.a", actions: ["create"] },
    ]);
    expect(parsePlan(duplicate).ok).toBe(false);
  });
  it("tolerates unknown fields and keeps __proto__ keys inert", () => {
    const json = JSON.parse(
      '{"format_version":"1.2","future_field":1,"resource_changes":[],"configuration":{"root_module":{"module_calls":{"__proto__":{"module":{"resources":[]},"extra":true}},"outputs":{"__proto__":{"expression":{"references":["x.y"]}}}}}}',
    );
    const parsed = parsePlan(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const calls = parsed.plan.configuration.root_module.module_calls;
    expect(calls).toBeInstanceOf(Map);
    expect([...calls.keys()]).toEqual(["__proto__"]);
    expect([...parsed.plan.configuration.root_module.outputs.keys()]).toEqual([
      "__proto__",
    ]);
    expect(({} as Record<string, unknown>).module).toBeUndefined();
    expect(Object.getPrototypeOf(calls)).toBe(Map.prototype);
  });
});
