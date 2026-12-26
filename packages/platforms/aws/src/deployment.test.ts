/* biome-ignore-all lint/suspicious/noTemplateCurlyInString: the expected values are Terraform expressions */
import {
  type DeploymentConfig,
  deploymentRegistryOptions,
  deploymentReviewerOptions,
  deriveDeployment,
  LOCAL_DEV_ISSUER,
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
import { deploymentIssues } from "./deployment.js";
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
      dashboard: "functions/dashboard.zip",
      shared: "functions/shared.zip",
      reviewer: "functions/reviewer.zip",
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
    expect(Object.keys(platform.functions).sort()).toEqual([
      "api",
      "dashboard",
      "shared",
    ]);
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
      // S11a: the reviewers' verdict keys and the signer's public keys.
      "SEIFERT_REVIEWER_KEYS",
      "SEIFERT_SIGNER_JWKS",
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
      small: {
        adapter: "executor-lambda",
        settings: "${module.executor-small.run_task_settings}",
        maxTimeoutSec: 840,
      },
    });
    // One job role for both executors, trusting their base roles and holding the runner's grants.
    const jobRole = main.module.platform as {
      runner_base_role_arns: string[];
      runner_job_policies: string[];
    };
    expect(jobRole.runner_base_role_arns).toEqual([
      "${module.executor-ecs.base_role_arn}",
      "${module.executor-small.base_role_arn}",
    ]);
    expect(jobRole.runner_job_policies.length).toBeGreaterThan(0);
    expect(main.module["executor-ecs"]).not.toHaveProperty("job_role_policies");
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
      '${module.executor-small.policies["run"]["primary"]}',
    ]);
    expect(
      orchestrator.definition.States.Run_small?.Branches?.[0]?.States
        .RunTask_small?.Arguments,
    ).toBe("${module.executor-small.states_run_task}");
    const small = main.module["executor-small"] as {
      timeout_sec: number;
      environment: Record<string, string>;
      states_invoke_template: string;
    };
    expect(small.timeout_sec).toBe(900);
    expect(Object.keys(small.environment).sort()).toEqual([
      "SEIFERT_BLOB_BUCKET",
      "SEIFERT_REGION",
      "SEIFERT_SOURCES",
      "SEIFERT_STORE_TABLE",
      "SEIFERT_VAULT_KEY_ID",
      "SEIFERT_VAULT_MAC_KEY_ID",
    ]);
    expect(JSON.parse(small.states_invoke_template)).toMatchObject({
      FunctionName: "@@SEIFERT_LAMBDA_FUNCTION_ARN@@",
      InvocationType: "RequestResponse",
    });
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

  it("puts the dashboard behind the example's ALB listener with the ALB session as the recent sign-in bound", () => {
    const main = generated();
    const platform = main.module.platform as Record<string, unknown> & {
      functions: Record<string, { roles: string[]; http: string[] }>;
      json_environment: Record<string, Record<string, unknown>>;
    };
    expect(platform.functions.dashboard).toMatchObject({
      roles: ["dashboard"],
      http: ["dashboard"],
    });
    expect(platform.dashboard_alb).toMatchObject({
      host: "seifert.example.com",
      priority: 100,
      session_timeout: 900,
      auth: { oidc: { client_id: "seifert-dashboard" } },
    });
    expect(platform.dashboard_oidc_client_secret).toBe(
      "${var.dashboard_oidc_client_secret}",
    );
    expect(
      Object.keys(platform.json_environment.dashboard ?? {}).sort(),
    ).toEqual(["SEIFERT_PROXY_AUTH", "SEIFERT_SOURCES"]);
  });

  it("refuses the standalone platform's local issuer", () => {
    const local = {
      issuer: LOCAL_DEV_ISSUER,
      audience: "seifert-local",
      jwks: { keys: [{ kty: "EC", crv: "P-256", x: "x", y: "y", kid: "k" }] },
      canonicalId: { type: "claim", claim: "sub", prefix: "local:" },
      grants: [],
    };
    const issues = deploymentIssues({
      ...clone(),
      issuers: [...(example.issuers ?? []), local as never],
    });
    expect(issues).toContainEqual(
      expect.objectContaining({
        path: `issuers.${example.issuers?.length ?? 0}.issuer`,
      }),
    );
  });

  it("refuses the dev proxy, a proxy that does not match the exposure, and an unexposed dashboard", () => {
    const paths = (d: DeploymentConfig) =>
      deploymentIssues(d).map((issue) => issue.path);
    const proxy = example.proxyAuth as Record<string, unknown>;
    expect(
      paths({ ...clone(), proxyAuth: { ...proxy, preset: "dev" } as never }),
    ).toContain("proxyAuth.preset");
    expect(
      paths({
        ...clone(),
        proxyAuth: { ...proxy, preset: "google-iap", audience: "x" } as never,
      }),
    ).toContain("proxyAuth.preset");
    expect(
      paths({
        ...clone(),
        proxyAuth: {
          ...proxy,
          signer:
            "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:loadbalancer/app/other/0123456789abcdef",
        } as never,
      }),
    ).toContain("proxyAuth.signer");
    const config = example.platform.config as Record<string, unknown>;
    const withConfig = (c: Record<string, unknown>) => ({
      ...clone(),
      platform: { ...example.platform, config: { ...config, ...c } },
    });
    expect(paths(withConfig({ dashboard: undefined }))).toContain(
      "platform.config.dashboard",
    );
    expect(paths(withConfig({ http: ["api"] }))).toContain(
      "platform.config.http",
    );
    expect(paths({ ...clone(), variables: {} })).toContain(
      "platform.config.dashboard.alb.auth.oidc.clientSecretVariable",
    );
  });

  it("refuses adapters it does not compose, naming the slot", () => {
    // Two ECS executors would share the runner's resource names (and its job role's name).
    const v = clone();
    v.executors = { ...v.executors, more: v.executors.ecs as never };
    expect(deploymentIssues(v)).toContainEqual(
      expect.objectContaining({
        path: "executors.more",
        message: expect.stringMatching(/runs one executor-ecs executor/),
      }),
    );
    const w = clone();
    const ecs = w.executors.ecs as NonNullable<
      DeploymentConfig["executors"]["ecs"]
    >;
    w.executors = {
      ecs: { ...ecs, manifest: { ...ecs.manifest, id: "executor-codebuild" } },
    };
    expect(validateDeployment(w)).toContainEqual({
      path: "executors.ecs",
      message: expect.stringMatching(
        /^CodeBuild is not supported: it runs build commands with a shell in the build image/,
      ),
    });
    const x = clone();
    x.executors = {
      ecs: { ...ecs, manifest: { ...ecs.manifest, id: "executor-other" } },
    };
    expect(validateDeployment(x)).toContainEqual({
      path: "executors.ecs",
      message:
        "The aws platform composes executor-ecs or executor-lambda here, not executor-other",
    });
  });

  it("gives steps its managed reviewers without their records, and the invoke grant for that function only (S11a)", () => {
    const main = generated();
    const platform = main.module.platform as {
      json_environment: Record<string, Record<string, unknown>>;
      functions: Record<string, { policies: string[] }>;
    };
    // The example's reviewer is hosted (S11b): steps invokes it by name in its own region.
    expect(platform.json_environment.shared?.SEIFERT_REVIEWERS).toEqual({
      planreview: {
        adapter: "reviewer-lambda",
        config: {
          functionName: "seifert-example-reviewer-planreview",
          auth: "signature",
          timeoutSec: 900,
        },
      },
    });
    expect(platform.json_environment.api).not.toHaveProperty(
      "SEIFERT_REVIEWERS",
    );
    // The api checks verdicts against the reviewer's KMS key and serves the signer's.
    expect(platform.json_environment.api?.SEIFERT_REVIEWER_KEYS).toEqual({
      planreview: "${module.reviewer-planreview.verdict_jwks}",
    });
    expect(platform.json_environment.api?.SEIFERT_SIGNER_JWKS).toBe(
      "${module.signer.public_jwks}",
    );
    // The steps function signs requests: it holds the signer's sign grant.
    expect(platform.functions.shared?.policies).toContain(
      `\${module.signer.policies["sign"]["primary"]}`,
    );
    expect(platform.functions.shared?.policies).toContain(
      `\${module.reviewer-planreview.policies["invoke"]["primary"]}`,
    );
    for (const id of ["api", "dashboard"])
      expect(platform.functions[id]?.policies).not.toContain(
        `\${module.reviewer-planreview.policies["invoke"]["primary"]}`,
      );
  });

  it("hosts the reference reviewer as its own function with its own key and policy (S11b)", () => {
    const main = generated();
    expect(main.module["reviewer-planreview"]).toMatchObject({
      hosted: {
        function_name: "seifert-example-reviewer-planreview",
        backend: "anthropic",
        api_key_secret_arn:
          "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:seifert-example/anthropic-api-key-AbCdEf",
      },
    });
    expect(main.module["reviewer-planreview"]).not.toHaveProperty(
      "function_arn",
    );
    const platform = main.module.platform as {
      functions: Record<string, unknown>;
      reviewers: Record<string, Record<string, unknown>>;
      reviewer_json_environment: Record<string, Record<string, unknown>>;
    };
    // Not a control-plane function.
    expect(Object.keys(platform.functions)).not.toContain("reviewer");
    expect(platform.reviewers).toEqual({
      planreview: {
        function_name: "seifert-example-reviewer-planreview",
        artifact: "functions/reviewer.zip",
        memory_mb: 512,
        timeout_sec: 900,
        architecture: "arm64",
        environment: {
          SEIFERT_REVIEWER_NAME: "planreview",
          SEIFERT_REVIEWER_KMS_KEY_ID:
            "${module.reviewer-planreview.verdict_key_arn}",
          SEIFERT_REVIEWER_API_KEY_SECRET_ARN:
            "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:seifert-example/anthropic-api-key-AbCdEf",
        },
        policy: "${module.reviewer-planreview.function_policy}",
      },
    });
    expect(platform.reviewer_json_environment.planreview).toEqual({
      SEIFERT_REVIEWER_REFERENCE: {
        backend: "anthropic",
        model: "claude-opus-5-5",
        effort: "high",
        maxTokens: 16000,
        fallbacks: false,
      },
      SEIFERT_REVIEWER_REQUEST_JWKS: "${module.signer.public_jwks}",
    });
  });

  it("refuses the test-only backend, a hosted reviewer without the role, the role without one, and a review longer than the function (S11b)", async () => {
    const { lambdaReviewer } = await import(
      "@moriyoshi/seifert-reviewer-lambda/deployment"
    );
    const hosted = (reference: Record<string, unknown>, extra = {}) =>
      lambdaReviewer({
        reference: reference as never,
        auth: "signature",
        timeoutSec: 900,
        ...extra,
      });
    const v = clone();
    v.reviewers = { planreview: hosted({ backend: "claude-cli" }) };
    expect(deploymentIssues(v)).toContainEqual({
      path: "reviewers.planreview.config.reference.backend",
      message: expect.stringMatching(/test-only/),
    });
    const config = example.platform.config as {
      roles: string[];
      split: string[];
    };
    const noRole = clone();
    noRole.platform = {
      ...example.platform,
      config: {
        ...config,
        roles: config.roles.filter((r) => r !== "reviewer"),
        split: config.split.filter((r) => r !== "reviewer"),
      },
    };
    expect(deploymentIssues(noRole).map((i) => i.path)).toContain(
      "reviewers.planreview.config.reference",
    );
    const roleOnly = clone();
    roleOnly.reviewers = {};
    expect(deploymentIssues(roleOnly).map((i) => i.path)).toContain(
      "platform.config.roles",
    );
    const long = clone();
    long.reviewers = {
      planreview: hosted({ backend: "bedrock" }, { timeoutSec: 3600 }),
    };
    expect(deploymentIssues(long)).toContainEqual({
      path: "reviewers.planreview.config.timeoutSec",
      message: expect.stringMatching(/900/),
    });
    expect(() =>
      lambdaReviewer({
        reference: { backend: "anthropic" },
        auth: "signature",
      }),
    ).toThrow(/apiKeySecretArn/);
  });

  it("refuses a runtime HMAC key, signed requests without a signer, and other reviewers", async () => {
    const { httpReviewer } = await import(
      "@moriyoshi/seifert-reviewer-http/deployment"
    );
    const { env } = await import("@moriyoshi/seifert-core");
    const planreview = example.reviewers?.planreview;
    if (!planreview) throw new Error("the example names planreview");
    const keys = {
      keys: [
        {
          kty: "OKP" as const,
          crv: "Ed25519" as const,
          x: "J_QC7MIl6wXbHS_y_XdyGEZBr_fYfRNbpaQRaohlEIo",
        },
      ],
    };
    const v = clone();
    v.reviewers = {
      local: httpReviewer({
        url: "https://r.example.com/",
        auth: "hmac",
        key: env("K"),
        verdictKeys: keys,
      }),
      odd: {
        ...(example.reviewers?.planreview as never as Record<string, never>),
        manifest: {
          ...(example.reviewers?.planreview?.manifest as never as Record<
            string,
            never
          >),
          id: "reviewer-other",
        },
      } as never,
    };
    const paths = deploymentIssues(v).map((i) => i.path);
    expect(paths).toEqual(
      expect.arrayContaining(["reviewers.local.config.key", "reviewers.odd"]),
    );
    const { signer: _s, ...unsigned } = clone();
    expect(deploymentIssues(unsigned as DeploymentConfig)).toContainEqual({
      path: "reviewers.planreview.config.auth",
      message: expect.stringMatching(
        /needs the deployment's signer|deployment's signer/,
      ),
    });
  });

  it("runs one executor of each adapter", () => {
    const v = clone();
    v.executors = { ...v.executors, tiny: v.executors.small as never };
    // The platform's own check (the generic ones also find the steps function's environment,
    // which a third executor's settings push past Lambda's 4 KB).
    expect(deploymentIssues(v)).toContainEqual({
      path: "executors.tiny",
      message:
        "The aws platform runs one executor-lambda executor (executors.small is one): its module names its resources after the deployment",
    });
  });

  it("refuses a deployment margin below the ECS stop path", () => {
    const v = { ...clone(), backstopMargin: "3m" };
    expect(validateDeployment(v)).toEqual([
      {
        path: "backstopMargin",
        message: expect.stringMatching(
          /below the 240s executors\.ecs \(executor-ecs\) needs/,
        ),
      },
      {
        path: "backstopMargin",
        message: expect.stringMatching(
          /below the 240s executors\.small \(executor-lambda\) needs/,
        ),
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

  it("compiles the example registry with the deployment's options and its role convention", async () => {
    const options = {
      ...deploymentRegistryOptions(example, { terraformVersion: "1.15.8" }),
      // The example's reviewer, taken as evaluated (its record is the operator's to make).
      reviewers: { planreview: {} },
    };
    // Without a record the registry is refused at the reviewer's evaluation (fail-closed).
    const unevaluated = parseStackRegistry(stacks, {
      ...options,
      reviewers: await deploymentReviewerOptions(
        example,
        `sha256:${"0".repeat(64)}`,
      ),
    });
    expect(unevaluated.ok ? [] : unevaluated.issues.map((i) => i.path)).toEqual(
      ["reviewers.planreview.config.evaluation"],
    );
    expect(options.executors).toEqual({
      ecs: { maxTimeoutSec: 86400, minBackstopMarginSec: 240 },
      small: { maxTimeoutSec: 840, minBackstopMarginSec: 240 },
    });
    // Lambda's 15 minutes (less the exit grace) bound a stack on it, named by its setting.
    const tooLong = parseStackRegistry(
      { "shared-dns": { ...stacks["shared-dns"], maxTimeout: "15m" } },
      options,
    );
    expect(tooLong.ok ? [] : tooLong.issues.map((i) => i.path)).toEqual([
      "stacks.shared-dns.maxTimeout",
    ]);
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
