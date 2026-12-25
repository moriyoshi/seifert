import { describe, expect, it } from "vitest";
import { STACK_NAME } from "./authorization.js";
import {
  parseDuration,
  parseStackRegistry,
  STACK_NAME_RULE,
  validateJobVariables,
} from "./stack-registry.js";

const entry = (overrides: Record<string, unknown> = {}) => ({
  source: {
    type: "github",
    repoId: 123456789,
    repo: "org/infra",
    path: "envs/prod/network",
  },
  terraform: { version: "~> 1.15.0" },
  executor: "ecs",
  maxTimeout: "45m",
  queueTimeout: "10m",
  target: {
    accountId: "111111111111",
    region: "ap-northeast-1",
    roleArn: "arn:aws:iam::111111111111:role/seifert-target",
  },
  planAccess: { roleArn: "arn:aws:iam::111111111111:role/seifert-plan" },
  variables: {
    image_tag: { type: "string", pattern: "^v\\d+\\.\\d+\\.\\d+$" },
  },
  approval: "none",
  ...overrides,
});
const options = {
  executors: { ecs: { maxTimeoutSec: 86_400 }, lambda: { maxTimeoutSec: 900 } },
  terraformVersion: "1.15.8",
};
const paths = (input: unknown) => {
  const result = parseStackRegistry(input, options);
  return result.ok ? [] : result.issues.map((i) => i.path);
};

describe("stack registry", () => {
  it("parses an entry with its defaults and limits", () => {
    const result = parseStackRegistry({ "prod-network": entry() }, options);
    expect(result.ok).toBe(true);
    const stack = result.ok ? result.registry.get("prod-network") : undefined;
    expect(stack).toMatchObject({
      name: "prod-network",
      maxTimeoutMs: 45 * 60_000,
      queueTimeoutMs: 10 * 60_000,
      plans: "serialize",
      provisioners: { mode: "exclude" },
      credentials: { slots: [] },
    });
  });

  it("requires an explicit approval setting: none or a policy (fail-closed)", () => {
    const { approval: _omitted, ...withoutApproval } = entry();
    const missing = parseStackRegistry({ net: withoutApproval }, options);
    expect(missing.ok).toBe(false);
    expect(missing.ok ? [] : missing.issues).toEqual([
      {
        path: "stacks.net.approval",
        message: "is required: none, or an approval policy",
      },
    ]);
    expect(paths({ net: entry({ approval: null }) })).toEqual([
      "stacks.net.approval",
    ]);
    expect(paths({ net: entry({ approval: [] }) })).toEqual([
      "stacks.net.approval",
    ]);
    expect(paths({ net: entry({ approval: "None" }) })).toEqual([
      "stacks.net.approval",
    ]);
    expect(paths({ net: entry({ approval: false }) })).toEqual([
      "stacks.net.approval",
    ]);
    const none = parseStackRegistry({ net: entry() }, options);
    expect(none.ok && none.registry.get("net")?.approval).toBe("none");
    // A policy is parsed (S7); its issues carry their own paths.
    expect(paths({ net: entry({ approval: { stages: [] } }) })).toEqual([
      "stacks.net.approval.stages",
    ]);
    const policy = parseStackRegistry(
      {
        net: entry({
          approval: {
            stages: [
              {
                name: "owners",
                obligations: [
                  { id: "platform", scope: "all", require: { human: 1 } },
                ],
              },
            ],
          },
        }),
      },
      options,
    );
    const parsed = policy.ok ? policy.registry.get("net")?.approval : undefined;
    expect(parsed !== "none" && parsed?.timeout).toBe("48h");
    expect(
      paths({
        net: entry({
          approval: {
            holdLeaseDuringApproval: true,
            stages: [
              {
                name: "owners",
                obligations: [
                  { id: "platform", scope: "all", require: { human: 1 } },
                ],
              },
            ],
          },
        }),
      }),
    ).toEqual(["stacks.net.approval"]);
  });

  it("refuses obligations a provider or provisioner exception names but the policy lacks", () => {
    expect(
      paths({
        net: entry({
          providers: {
            allow: [
              {
                source: "registry.terraform.io/hashicorp/local",
                requireObligation: "security",
              },
            ],
          },
          provisioners: {
            allow: [
              {
                address: "terraform_data.x",
                types: ["local-exec"],
                requireObligation: "security",
              },
            ],
          },
        }),
      }),
    ).toEqual([
      "stacks.net.providers.allow.0.requireObligation",
      "stacks.net.provisioners.allow.0.requireObligation",
    ]);
  });

  it("refuses http and external on every stack, with or without an obligation", () => {
    expect(
      paths({
        net: entry({
          providers: {
            allow: [
              {
                source: "registry.terraform.io/hashicorp/http",
                requireObligation: "security",
              },
              { source: "registry.opentofu.org/hashicorp/external" },
            ],
          },
        }),
      }),
    ).toEqual([
      "stacks.net.providers.allow.0.source",
      "stacks.net.providers.allow.1.source",
    ]);
  });

  it("uses one stack name rule in the registry and in grants", () => {
    expect(STACK_NAME).toBe(STACK_NAME_RULE);
    for (const name of ["prod-network", "a", "x1", "a".repeat(63)])
      expect(STACK_NAME_RULE.test(name)).toBe(true);
    for (const name of [
      "Prod",
      "-a",
      "a-",
      "a.b",
      "a_b",
      "a#b",
      "a".repeat(64),
      "",
    ])
      expect(STACK_NAME_RULE.test(name)).toBe(false);
    expect(paths({ Prod: entry() })).toEqual(["stacks.Prod"]);
  });

  it("parses credential slots, several per stack, with path-named issues", () => {
    const slot = (overrides: Record<string, unknown> = {}) => ({
      id: "prod",
      accountId: "111111111111",
      mode: "assume",
      roleArn: "arn:aws:iam::111111111111:role/seifert-apply-prod",
      principalBinding: "identity-center",
      ...overrides,
    });
    const parsed = parseStackRegistry(
      {
        net: entry({
          credentials: {
            slots: [
              slot(),
              slot({
                id: "dns",
                accountId: "222222222222",
                mode: "direct",
                roleArn: undefined,
                planRoleArn: "arn:aws:iam::222222222222:role/seifert/x/plan",
                principalBinding: {
                  type: "mapping",
                  principals: {
                    "email:alice@example.com": [
                      "arn:aws:sts::222222222222:assumed-role/Approver/alice",
                    ],
                  },
                },
                minRemaining: "1h",
              }),
            ],
          },
        }),
      },
      options,
    );
    expect(parsed.ok).toBe(true);
    const credentials = parsed.ok
      ? parsed.registry.get("net")?.credentials
      : undefined;
    expect(credentials).toMatchObject({
      timeoutMs: 24 * 3_600_000,
      slots: [
        {
          id: "prod",
          mode: "assume",
          actor: "human",
          minRemainingMs: 30 * 60_000,
          principalBinding: {
            type: "identity-center",
            canonicalId: { type: "email" },
          },
        },
        { id: "dns", mode: "direct", minRemainingMs: 3_600_000 },
      ],
    });
    const one = (s: Record<string, unknown>, extra = {}) =>
      paths({ net: entry({ credentials: { slots: [slot(s)] }, ...extra }) });
    expect(one({ id: "Bad#" })).toEqual(["stacks.net.credentials.slots.0.id"]);
    expect(one({ principalBinding: undefined })).toEqual([
      "stacks.net.credentials.slots.0.principalBinding",
    ]);
    expect(one({ roleArn: undefined })).toEqual([
      "stacks.net.credentials.slots.0.roleArn",
    ]);
    expect(
      one({ roleArn: "arn:aws:iam::999999999999:role/seifert-apply" }),
    ).toEqual(["stacks.net.credentials.slots.0.roleArn"]);
    expect(one({ mode: "direct" })).toEqual([
      "stacks.net.credentials.slots.0.roleArn",
    ]);
    expect(one({ actor: "ai" })).toEqual([
      "stacks.net.credentials.slots.0.actor",
    ]);
    expect(one({ minRemaining: "5m" })).toEqual([
      "stacks.net.credentials.slots.0.minRemaining",
    ]);
    // Another account needs its own read-only plan role.
    expect(
      one({
        accountId: "222222222222",
        roleArn: "arn:aws:iam::222222222222:role/seifert-apply",
      }),
    ).toEqual(["stacks.net.credentials.slots.0.planRoleArn"]);
    // Role chaining caps assume mode at an hour: refused, not clamped.
    expect(one({}, { maxTimeout: "2h" })).toEqual([
      "stacks.net.credentials.slots.0.mode",
    ]);
    expect(
      one({ mode: "direct", roleArn: undefined }, { maxTimeout: "2h" }),
    ).toEqual([]);
    expect(
      one({
        principalBinding: {
          type: "mapping",
          principals: {
            "email:a@example.com": ["arn:aws:iam::999999999999:user/a"],
          },
        },
      }),
    ).toEqual([
      "stacks.net.credentials.slots.0.principalBinding.principals.email:a@example.com.0",
    ]);
    expect(
      paths({
        net: entry({
          credentials: { slots: [slot(), slot({ id: "prod" })] },
        }),
      }),
    ).toEqual(["stacks.net.credentials.slots"]);
    // suppliedBy: refused without obligations, required with a policy, checked against it.
    expect(one({ suppliedBy: { obligations: ["platform"] } })).toEqual([
      "stacks.net.credentials.slots.0.suppliedBy",
    ]);
    const approval = {
      stages: [
        {
          name: "owners",
          obligations: [
            { id: "platform", scope: "all", require: { human: 1 } },
          ],
        },
      ],
    };
    expect(one({}, { approval })).toEqual([
      "stacks.net.credentials.slots.0.suppliedBy",
    ]);
    expect(one({ suppliedBy: { obligations: ["dba"] } }, { approval })).toEqual(
      ["stacks.net.credentials.slots.0.suppliedBy.obligations.0"],
    );
    expect(
      one({ suppliedBy: { obligations: ["platform"] } }, { approval }),
    ).toEqual([]);
  });

  it("checks the Terraform constraint against the runner image", () => {
    expect(
      paths({ net: entry({ terraform: { version: ">= 1.16.0" } }) }),
    ).toEqual(["stacks.net.terraform.version"]);
    expect(
      paths({ net: entry({ terraform: { version: "one point ten" } }) }),
    ).toEqual(["stacks.net.terraform.version"]);
    expect(parseStackRegistry({}, { terraformVersion: "x" })).toMatchObject({
      ok: false,
      issues: [{ path: "terraformVersion" }],
    });
  });

  it("checks the executor and its maximum timeout", () => {
    expect(paths({ net: entry({ executor: "codebuild" }) })).toEqual([
      "stacks.net.executor",
    ]);
    expect(
      paths({ net: entry({ executor: "lambda", maxTimeout: "16m" }) }),
    ).toEqual(["stacks.net.maxTimeout"]);
    expect(
      paths({ net: entry({ executor: "lambda", maxTimeout: "15m" }) }),
    ).toEqual([]);
    expect(paths({ net: entry({ maxTimeout: "45 minutes" }) })).toEqual([
      "stacks.net.maxTimeout",
    ]);
    expect(paths({ net: entry({ plans: "random" }) })).toEqual([
      "stacks.net.plans",
    ]);
  });

  it("takes an optional backstop margin of at least a minute", () => {
    const result = parseStackRegistry(
      { net: entry({ backstopMargin: "20m" }) },
      options,
    );
    expect(result.ok && result.registry.get("net")?.backstopMarginMs).toBe(
      20 * 60_000,
    );
    const plain = parseStackRegistry({ net: entry() }, options);
    expect(plain.ok && plain.registry.get("net")).not.toHaveProperty(
      "backstopMarginMs",
    );
    expect(paths({ net: entry({ backstopMargin: "30s" }) })).toEqual([
      "stacks.net.backstopMargin",
    ]);
    expect(paths({ net: entry({ backstopMargin: "soon" }) })).toEqual([
      "stacks.net.backstopMargin",
    ]);
  });

  it("refuses a margin below what the stack's executor needs to stop a run (ECS)", () => {
    const ecs = {
      ...options,
      executors: { ecs: { maxTimeoutSec: 86_400, minBackstopMarginSec: 240 } },
    };
    const issues = (input: unknown, extra = {}) => {
      const result = parseStackRegistry(input, { ...ecs, ...extra });
      return result.ok ? [] : result.issues;
    };
    expect(issues({ net: entry({ backstopMargin: "3m" }) })).toEqual([
      {
        path: "stacks.net.backstopMargin",
        message:
          "180s is below the 240s executor ecs needs to stop a run before the lease expires",
      },
    ]);
    expect(issues({ net: entry({ backstopMargin: "4m" }) })).toEqual([]);
    // Without its own margin a stack takes the deployment's (10m unless set).
    expect(issues({ net: entry() })).toEqual([]);
    expect(
      issues({ net: entry() }, { defaultBackstopMarginMs: 120_000 }),
    ).toEqual([
      {
        path: "stacks.net.backstopMargin",
        message:
          "120s (the deployment's backstopMargin) is below the 240s executor ecs needs to stop a run before the lease expires",
      },
    ]);
  });

  it("refuses bad variable declarations", () => {
    expect(
      paths({
        net: entry({ variables: { x: { type: "bool", pattern: "a" } } }),
      }),
    ).toEqual(["stacks.net.variables.x"]);
    expect(
      paths({
        net: entry({ variables: { x: { type: "string", pattern: "(" } } }),
      }),
    ).toEqual(["stacks.net.variables.x.pattern"]);
    expect(
      paths({ net: entry({ variables: { "1x": { type: "string" } } }) }),
    ).toEqual(["stacks.net.variables.1x"]);
    expect(
      paths({ net: entry({ variables: { constructor: { type: "string" } } }) }),
    ).toEqual(["stacks.net.variables.constructor"]);
  });

  it("parses durations", () => {
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(parseDuration("7d")).toBe(604_800_000);
    for (const text of ["0m", "1.5h", "10", "m", "-1m"])
      expect(parseDuration(text)).toBeUndefined();
  });
});

describe("job variables", () => {
  const declared = {
    image_tag: { type: "string" as const, pattern: "v\\d+\\.\\d+\\.\\d+" },
    replicas: { type: "number" as const, minimum: 1, maximum: 9 },
    debug: { type: "bool" as const },
    tier: { type: "string" as const, enum: ["small", "large"] },
  };
  const at = (variables: unknown) =>
    validateJobVariables(declared, variables).map((i) => i.path);
  it("accepts declared values within their constraints", () => {
    expect(at(undefined)).toEqual([]);
    expect(
      at({ image_tag: "v1.2.3", replicas: 3, debug: false, tier: "small" }),
    ).toEqual([]);
  });
  it("refuses undeclared names, wrong types and values outside the constraints", () => {
    expect(at({ other: 1 })).toEqual(["variables.other"]);
    expect(at({ ["__proto__"]: 1, toString: "x" })).toEqual([
      "variables.__proto__",
      "variables.toString",
    ]);
    expect(at(JSON.parse('{"__proto__": 1}'))).toEqual(["variables.__proto__"]);
    expect(at({ image_tag: "v1.2.3-rc1" })).toEqual(["variables.image_tag"]);
    expect(at({ image_tag: 1 })).toEqual(["variables.image_tag"]);
    expect(at({ replicas: 10 })).toEqual(["variables.replicas"]);
    expect(at({ replicas: Number.NaN })).toEqual(["variables.replicas"]);
    expect(at({ debug: "true" })).toEqual(["variables.debug"]);
    expect(at({ tier: "medium" })).toEqual(["variables.tier"]);
    expect(at([])).toEqual(["variables"]);
    expect(at({ image_tag: "x".repeat(2000) })).toEqual([
      "variables.image_tag",
    ]);
  });
});
