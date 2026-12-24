import {
  type AdapterSelection,
  type DeploymentConfig,
  deploymentValue,
  out,
  type PlatformSelection,
  PORT_REQUIREMENTS,
  type PortKind,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/**
 * An illustrative AWS-shaped deployment for generator tests. The descriptors follow the HCL module
 * contracts loosely; they are fixtures, not the S6 adapters.
 */
const ROLES = ["api", "steps", "runner", "dashboard", "reviewer"] as const;

function capabilitiesOf(kind: PortKind): string[] {
  return [
    ...new Set(
      PORT_REQUIREMENTS.filter((row) => row.kind === kind).map(
        (row) => row.capability,
      ),
    ),
  ];
}

/** A selection backed by `infra/modules/aws/<component>` with one policy per capability. */
export function exampleSelection(
  kind: PortKind,
  component: string,
  bindingName: string,
): AdapterSelection {
  return {
    manifest: {
      id: `example-${component}`,
      kind,
      configSchema: z.strictObject({}),
      capabilities:
        kind === "store"
          ? { conditionalWrites: true }
          : kind === "executor"
            ? {
                maxTimeoutSec: 86400,
                ephemeralDiskGiB: 20,
                network: "private-subnets",
                gracefulCancel: true,
              }
            : {},
      runtimes: ["node"],
      requires: ["aws-credentials"],
    },
    config: {},
    runtimeModule: `@example/${component}`,
    infra: {
      module: {
        provider: "aws",
        component,
        outputs: {
          arn: "string",
          name: "string",
          policies: { map: { map: "json-document" } },
        },
      },
      inputs: () => ({
        name: deploymentValue("name"),
        tags: deploymentValue("tags"),
      }),
      resources: { primary: out("arn") },
      capabilities: Object.fromEntries(
        capabilitiesOf(kind).map((capability) => [
          capability,
          { primary: out("policies", capability, "primary") },
        ]),
      ),
      bindings: [
        {
          name: bindingName,
          kind: "env",
          purpose: "primary",
          value: out("name"),
        },
      ],
    },
  };
}

export function examplePlatform(id = "example-aws"): PlatformSelection {
  return {
    manifest: {
      id,
      kind: "platform",
      runtime: "node",
      compute: "function",
      configSchema: z.object({
        roles: z.array(z.enum(ROLES)),
        split: z.array(z.enum(ROLES)),
        http: z.array(z.enum(ROLES)).optional(),
        settings: z
          .partialRecord(
            z.enum(ROLES),
            z.object({
              timeoutSec: z.number().optional(),
              memoryMb: z.number().optional(),
            }),
          )
          .optional(),
      }),
      capabilities: {},
      runtimes: ["node"],
      requires: [],
      provides: ["aws-credentials"],
      authorization: "iam",
      bindingKinds: ["env", "secret"],
      configReferenceKinds: ["env", "variable"],
      deliversConfigBindings: true,
      reservedBindings: ["AWS_REGION", "AWS_LAMBDA_*"],
    },
    config: {
      roles: ["api", "steps", "runner", "dashboard"],
      split: ["api"],
      http: ["api", "dashboard"],
    },
    runtimeModule: `@example/${id}`,
    infra: {
      module: {
        provider: "aws",
        component: "lambda-app",
        outputs: { api_url: "string", dashboard_url: "string" },
      },
      inputs: (_config, view) => ({
        name: deploymentValue("name"),
        tags: deploymentValue("tags"),
        functions: Object.fromEntries(
          view.functions.map((fn) => [
            fn.id,
            {
              artifact: fn.artifact,
              http: fn.http.length > 0,
              environment: Object.fromEntries(
                fn.envBindings.map((item) => [
                  item.binding.name,
                  item.binding.value,
                ]),
              ),
              policies: fn.policies.flatMap((grant) =>
                grant.policyOutput ? [grant.policyOutput] : [],
              ),
            },
          ]),
        ),
      }),
      resources: {},
      capabilities: {},
      bindings: [],
    },
  };
}

const EXAMPLE_GRANTS = [
  {
    claim: "repository_id",
    value: "123456789",
    stacks: ["*all"],
    scopes: ["plan:create" as const],
  },
];
/** The api role needs an issuer and the dashboard role a proxy (refused at validation otherwise). */
export const EXAMPLE_AUTH = {
  issuers: [
    {
      preset: "github-actions" as const,
      audience: "https://seifert.example.test",
      grants: EXAMPLE_GRANTS,
    },
  ],
  proxyAuth: {
    preset: "google-iap" as const,
    audience: "/projects/1/global/backendServices/2",
    grants: EXAMPLE_GRANTS,
  },
};

/** The example deployment: one of each required port, an ECS executor and a GitHub source. */
export function exampleDeployment(): DeploymentConfig {
  return {
    name: "aws-example",
    providers: {
      aws: {
        source: "hashicorp/aws",
        version: ">= 6.32.1, < 7.0",
        region: "us-east-1",
        tags: { app: "seifert" },
      },
    },
    outputs: { api_url: out("api_url") },
    platform: examplePlatform(),
    store: exampleSelection("store", "dynamodb", "SEIFERT_TABLE"),
    orchestrator: exampleSelection(
      "orchestrator",
      "step-functions",
      "SEIFERT_STATE_MACHINE",
    ),
    executors: {
      ecs: exampleSelection("executor", "ecs-runner", "SEIFERT_ECS_CLUSTER"),
    },
    sources: {
      github: exampleSelection(
        "source",
        "github-app-secret",
        "SEIFERT_GITHUB_APP",
      ),
    },
    blob: exampleSelection("blob", "s3", "SEIFERT_BUCKET"),
    vault: exampleSelection("vault", "kms-vault-key", "SEIFERT_VAULT_KEY"),
    ...EXAMPLE_AUTH,
  };
}
