/* biome-ignore-all lint/suspicious/noTemplateCurlyInString: the expected values are Terraform expressions */
import {
  type DeploymentConfig,
  deploymentRegistryOptions,
  deriveDeployment,
  parseStackRegistry,
  resolveDeployment,
  validateDeployment,
} from "@moriyoshi/seifert-core";
import { ecsExecutor } from "@moriyoshi/seifert-executor-ecs/deployment";
import { generate } from "@moriyoshi/seifert-infra-gen";
import { describe, expect, it } from "vitest";
import example from "../../../../deployments/aws-example/deployment.ts";
import stacks from "../../../../deployments/aws-example/stacks.json" with {
  type: "json",
};
import { environmentBytes, registryIssues } from "./index.js";

const clone = (): DeploymentConfig => ({ ...example });

function generated() {
  const result = generate(resolveDeployment(example), {
    outputDirectory: "out",
    modulesDirectory: "infra/modules",
    moduleSource: { mode: "vendor" },
    generationEnv: {},
    artifactPaths: {
      api: "functions/api.zip",
      shared: "functions/shared.zip",
      registry: "registry.json",
    },
  });
  if (result.kind !== "terraform") throw new Error(result.reason);
  return JSON.parse(result.files["main.tf.json"] as string) as {
    module: Record<string, Record<string, unknown>>;
  };
}

describe("the aws platform", () => {
  it("validates the example deployment", () => {
    expect(validateDeployment(example)).toEqual([]);
  });

  it("generates a root: the control plane without the runner, the state machine and the runner's task", () => {
    const main = generated();
    const platform = main.module.platform as {
      functions: Record<
        string,
        { roles: string[]; environment: Record<string, string> }
      >;
      json_environment: Record<string, Record<string, unknown>>;
      registry: { file: string; bucket: string };
    };
    expect(Object.keys(platform.functions).sort()).toEqual(["api", "shared"]);
    expect(platform.functions.shared?.roles).toEqual(["steps"]);
    expect(platform.registry).toEqual({
      file: "registry.json",
      bucket: "${module.blob.bucket_name}",
    });
    expect(platform.functions.api?.environment).toMatchObject({
      SEIFERT_DEPLOYMENT: "seifert-example",
      SEIFERT_STATE_MACHINE_ARN: "${module.orchestrator.state_machine_arn}",
      SEIFERT_BACKSTOP_MARGIN_MS: "600000",
    });
    expect(Object.keys(platform.json_environment.api ?? {}).sort()).toEqual([
      "SEIFERT_ISSUERS",
      "SEIFERT_SOURCES",
    ]);
    // The workflow (steps) announces events through the example's EventBridge notifier.
    expect(platform.json_environment.shared?.SEIFERT_NOTIFIER).toEqual({
      adapter: "notifier-eventbridge",
      config: {},
    });
    expect(platform.functions.shared?.environment).toMatchObject({
      SEIFERT_NOTIFIER_EVENT_BUS: "${module.notifier.bus_arn}",
      // The workflow exports the audit trail to the Object Lock archive.
      SEIFERT_AUDIT_BUCKET: "${module.audit.bucket_name}",
    });
    expect(platform.functions.api?.environment).not.toHaveProperty(
      "SEIFERT_AUDIT_BUCKET",
    );
    expect(platform.json_environment.shared?.SEIFERT_EXECUTORS).toEqual({
      ecs: {
        adapter: "executor-ecs",
        settings: "${module.executor-ecs.run_task_settings}",
        maxTimeoutSec: 86400,
      },
    });
    const sources = platform.json_environment.api?.SEIFERT_SOURCES as Record<
      string,
      { config: Record<string, unknown> }
    >;
    expect(sources.github?.config.privateKeySecret).toBe(
      "${module.source-github.secret_arn}",
    );
    const orchestrator = main.module.orchestrator as {
      steps_function_name: string;
      run_policies: string[];
      definition: {
        States: Record<
          string,
          { Branches?: { States: Record<string, { Arguments?: unknown }> }[] }
        >;
      };
    };
    expect(orchestrator.steps_function_name).toBe("seifert-example-shared");
    expect(orchestrator.run_policies).toEqual([
      '${module.executor-ecs.policies["run"]["primary"]}',
    ]);
    expect(
      orchestrator.definition.States.Run_ecs?.Branches?.[0]?.States.RunTask_ecs
        ?.Arguments,
    ).toBe("${module.executor-ecs.states_run_task}");
    const ecs = main.module["executor-ecs"] as {
      environment: Record<string, string>;
      states_run_task_template: string;
    };
    expect(Object.keys(ecs.environment).sort()).toEqual([
      "SEIFERT_BLOB_BUCKET",
      "SEIFERT_REGION",
      "SEIFERT_SOURCES",
      "SEIFERT_STORE_TABLE",
      "SEIFERT_VAULT_KEY_ID",
      "SEIFERT_VAULT_MAC_KEY_ID",
    ]);
    expect(JSON.parse(ecs.environment.SEIFERT_SOURCES as string)).toMatchObject(
      {
        github: { adapter: "source-github-app" },
        archives: { adapter: "source-s3" },
      },
    );
    expect(JSON.parse(ecs.states_run_task_template)).toMatchObject({
      Cluster: "@@SEIFERT_ECS_CLUSTER_ARN@@",
      LaunchType: "FARGATE",
    });
    expect(main.module.vault).toMatchObject({
      runner_role_suffixes: ["runner-job"],
    });
  });

  it("refuses adapters it does not compose, naming the slot", () => {
    // Two ECS executors would share the runner's binding names (and its job role's name).
    const v = clone();
    v.executors = { ...v.executors, more: v.executors.ecs as never };
    expect(validateDeployment(v)).toContainEqual(
      expect.objectContaining({
        message: expect.stringMatching(/Duplicate binding/),
      }),
    );
    const w = clone();
    const ecs = w.executors.ecs as NonNullable<
      DeploymentConfig["executors"]["ecs"]
    >;
    w.executors = {
      ecs: { ...ecs, manifest: { ...ecs.manifest, id: "executor-lambda" } },
    };
    expect(validateDeployment(w).map((issue) => issue.path)).toContain(
      "executors.ecs",
    );
  });

  it("refuses a deployment margin below the ECS stop path", () => {
    const v = { ...clone(), backstopMargin: "3m" };
    expect(validateDeployment(v)).toEqual([
      {
        path: "backstopMargin",
        message: expect.stringMatching(/below the 240s an ECS executor needs/),
      },
    ]);
  });

  it("refuses runtime environment references in the authentication settings", () => {
    const v = clone();
    v.issuers = [
      {
        preset: "github-actions",
        audience: {
          [Symbol.for("@moriyoshi/seifert-infra-reference")]: "env",
          name: "AUDIENCE",
          phase: "runtime",
        } as never,
        grants: [
          {
            claim: "repository_id",
            value: "1",
            stacks: ["prod-network"],
            scopes: ["plan:create"],
          },
        ],
      },
    ];
    // The generic check of the platform's inputs refuses it first, naming where it went.
    expect(validateDeployment(v)).toEqual([
      {
        path: "platform.infra.inputs.json_environment.api.SEIFERT_ISSUERS.0.audience",
        message:
          "Runtime environment reference cannot resolve during generation",
      },
    ]);
  });

  it("refuses the api role without issuers and requires the control plane's roles", () => {
    const { issuers: _issuers, ...rest } = clone();
    expect(validateDeployment(rest).map((issue) => issue.path)).toContain(
      "issuers",
    );
    const v = clone();
    v.platform = {
      ...v.platform,
      config: { roles: ["api", "runner"], split: [], http: ["api"] },
    };
    expect(validateDeployment(v)).toContainEqual(
      expect.objectContaining({ path: "platform.config.roles" }),
    );
  });

  it("keeps every function's environment within Lambda's 4 KB", () => {
    const sizes = environmentBytes(deriveDeployment(example));
    for (const bytes of sizes.values()) expect(bytes).toBeLessThan(4096);
    const v = clone();
    v.issuers = Array.from({ length: 20 }, (_, i) => ({
      preset: "github-actions" as const,
      issuer: `https://issuer-${i}.example.com`,
      audience: "https://seifert.example.com",
      canonicalId: { type: "claim" as const, claim: "sub", prefix: "x:" },
      grants: [
        {
          claim: "repository_id",
          value: `${i}`.repeat(40),
          stacks: ["prod-network"],
          scopes: ["plan:create" as const],
        },
      ],
    }));
    expect(validateDeployment(v)).toEqual([
      {
        path: "platform.infra.inputs",
        message: expect.stringMatching(/environment would be about \d+ bytes/),
      },
    ]);
  });

  it("compiles the example registry with the deployment's options and its role convention", () => {
    const options = deploymentRegistryOptions(example, {
      terraformVersion: "1.15.8",
    });
    expect(options.executors).toEqual({
      ecs: { maxTimeoutSec: 86400, minBackstopMarginSec: 240 },
    });
    expect(options.generators).toEqual({});
    const parsed = parseStackRegistry(stacks, options);
    expect(parsed.ok ? [] : parsed.issues).toEqual([]);
    if (!parsed.ok) return;
    expect(registryIssues(example, parsed.registry)).toEqual([]);
    const elsewhere = parseStackRegistry(
      {
        "prod-network": {
          ...stacks["prod-network"],
          target: {
            ...stacks["prod-network"].target,
            roleArn: "arn:aws:iam::333333333333:role/admin",
          },
        },
      },
      options,
    );
    expect(
      elsewhere.ok
        ? registryIssues(example, elsewhere.registry).map((i) => i.path)
        : [],
    ).toEqual([
      "stacks.prod-network.target.roleArn",
      "stacks.prod-network.target.roleArn",
    ]);
    // Slots: a planRoleArn is a job-role role in the slot's account; a slot role is not one.
    const slotted = parseStackRegistry(
      {
        "prod-network": {
          ...stacks["prod-network"],
          credentials: {
            slots: [
              {
                id: "dns",
                accountId: "333333333333",
                mode: "assume",
                roleArn:
                  "arn:aws:iam::333333333333:role/seifert/seifert-example/target",
                planRoleArn: "arn:aws:iam::333333333333:role/readonly",
                suppliedBy: { obligations: ["platform"] },
                principalBinding: "identity-center",
              },
            ],
          },
        },
      },
      options,
    );
    expect(
      slotted.ok
        ? registryIssues(example, slotted.registry).map((i) => i.path)
        : slotted.issues,
    ).toEqual([
      "stacks.prod-network.credentials.slots.0.roleArn",
      "stacks.prod-network.credentials.slots.0.planRoleArn",
    ]);
    // A generator is refused: the image ships none.
    const generator = parseStackRegistry(
      {
        g: {
          ...stacks["prod-network"],
          generator: { tool: "errtraq", version: "1.0.0", stackFile: "s.ts" },
        },
      },
      options,
    );
    expect(generator.ok ? [] : generator.issues.map((i) => i.path)).toEqual([
      "stacks.g.generator.version",
    ]);
  });

  it("builds an ECS executor that the platform accepts", () => {
    expect(
      ecsExecutor({
        vpcId: "vpc-0123456789abcdef0",
        subnets: ["subnet-0123456789abcdef0"],
        image: `r@sha256:${"0".repeat(64)}`,
      }).manifest.capabilities.minBackstopMarginSec,
    ).toBe(240);
  });
});
