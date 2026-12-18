import { describe, expect, it } from "vitest";
import {
  buildConfigGraph,
  collectReferences,
  dependents,
} from "./config-graph.js";
import exclusion from "./fixtures/plan-exclusion.json" with { type: "json" };
import { parsePlan } from "./plan-schema.js";
import { parsedFixture, planJson, resource } from "./test-support/plans.js";

const graphOf = (root: Record<string, unknown>) => {
  const parsed = parsePlan(planJson([], root));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return buildConfigGraph(parsed.plan.configuration.root_module);
};
const deps = (graph: ReturnType<typeof graphOf>, ...roots: string[]) =>
  [...dependents(graph, roots).keys()].sort();

describe("configuration dependency graph", () => {
  it("follows references across module boundaries in the real fixture", () => {
    const graph = buildConfigGraph(
      parsedFixture(exclusion).configuration.root_module,
    );
    // The opaque `local` nodes stand for locals, which plan JSON does not describe.
    expect(deps(graph, "terraform_data.web")).toEqual([
      "local",
      "module.child.local",
      "module.child.output.inner_id",
      "module.child.terraform_data.inner",
      "module.child.var.x",
      "output.dependent_out",
      "terraform_data.dependent",
    ]);
    expect(deps(graph, "terraform_data.plain")).toEqual([
      "local",
      "output.plain_out",
    ]);
    expect(graph.rootOutputs).toEqual([
      "output.dependent_out",
      "output.plain_out",
    ]);
  });
  it("records which roots each dependent comes from", () => {
    const graph = graphOf({
      resources: [
        resource("aws_s3_bucket.a"),
        resource("aws_s3_bucket.b"),
        resource("aws_s3_bucket.c", {
          references: ["aws_s3_bucket.a.id", "aws_s3_bucket.b"],
        }),
      ],
    });
    const map = dependents(graph, ["aws_s3_bucket.a", "aws_s3_bucket.b"]);
    expect([...(map.get("aws_s3_bucket.c") ?? [])].sort()).toEqual([
      "aws_s3_bucket.a",
      "aws_s3_bucket.b",
    ]);
  });
  it("treats locals and unresolved references as depending on the whole module", () => {
    const graph = graphOf({
      resources: [
        resource("aws_s3_bucket.a"),
        resource("aws_s3_bucket.b", { references: ["local.name"] }),
        resource("aws_s3_bucket.c", { references: ["ephemeral.x.y"] }),
        resource("aws_s3_bucket.d", {
          references: ["var.root_input", "path.module"],
        }),
      ],
    });
    expect(deps(graph, "aws_s3_bucket.a")).toEqual([
      "aws_s3_bucket.b",
      "aws_s3_bucket.c",
      "local",
    ]);
  });
  it("follows depends_on, count, for_each and module-call arguments", () => {
    const graph = graphOf({
      resources: [
        resource("aws_s3_bucket.a"),
        {
          ...resource("aws_s3_bucket.b"),
          count_expression: { references: ["aws_s3_bucket.a"] },
        },
        resource("aws_s3_bucket.c", { dependsOn: ["module.m"] }),
      ],
      module_calls: {
        m: {
          for_each_expression: { references: ["aws_s3_bucket.a"] },
          module: { resources: [resource("aws_sqs_queue.q")] },
        },
        n: {
          depends_on: ["aws_s3_bucket.b"],
          module: { resources: [resource("aws_sns_topic.t")] },
        },
      },
    });
    expect(deps(graph, "aws_s3_bucket.a")).toEqual([
      "aws_s3_bucket.b",
      "aws_s3_bucket.c",
      "local",
      "module.m.aws_sqs_queue.q",
      "module.m.call",
      "module.m.local",
      "module.n.aws_sns_topic.t",
      "module.n.call",
      "module.n.local",
    ]);
  });
  it("collects references from nested expressions using own properties only", () => {
    const expressions = JSON.parse(
      '{"a":{"references":["x.y"]},"block":[{"b":{"references":["z.w"]}}],"__proto__":{"references":["p.q"]}}',
    );
    expect(collectReferences(expressions).sort()).toEqual([
      "p.q",
      "x.y",
      "z.w",
    ]);
  });
});
