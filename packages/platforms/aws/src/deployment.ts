import {
  artifact,
  type DeploymentConfig,
  type DeploymentFunction,
  type DeploymentValidationIssue,
  type DeploymentView,
  deploymentValue,
  FUNCTION_ROLES,
  type InfraDescriptor,
  type InfraValue,
  isEnvRef,
  isInfraRef,
  output,
  type PlatformManifest,
  type PlatformSelection,
  parseDuration,
  REGISTRY_ARTIFACT,
  rawAuthSettings,
  UNSUPPORTED_EXECUTORS,
  withoutReferences,
} from "@moriyoshi/seifert-core";
import { ECS_MIN_BACKSTOP_MARGIN_SEC } from "@moriyoshi/seifert-executor-ecs/deployment";
import { stateMachineIssues } from "@moriyoshi/seifert-orchestrator-sfn";
import { z } from "zod";

/**
 * The AWS platform (ARCHITECTURE.md, "Components"): the control plane's api, steps and dashboard
 * roles as Lambda functions (`infra/modules/aws/lambda-app`, the api behind an HTTP API), the
 * job workflow on Step Functions (`orchestrator-sfn`), runners on ECS Fargate (`executor-ecs`) and
 * Lambda (`executor-lambda`, S9; at most one of each),
 * DynamoDB (`store-dynamodb`), S3 (`blob-s3`), KMS (`vault-kms`) and the GitHub App and versioned
 * S3 sources. The `runner` role is not a function here: its grants go to the runner's job role,
 * which this platform's module creates (`runner-job-role`) for every executor's base role to assume.
 *
 * Environment the functions get (the deployed runtime reads it, `runtime.ts`): the adapters'
 * bindings, `SEIFERT_ROLES`, `SEIFERT_SOURCES` (each `sources` key's adapter and config, with the
 * GitHub App key's secret ARN), `SEIFERT_EXECUTORS` (steps: each executor's run-task settings),
 * `SEIFERT_NOTIFIER` (steps: the notifier's adapter and config, when there is one),
 * `SEIFERT_ISSUERS` (api) and `SEIFERT_PROXY_AUTH` (dashboard) as JSON, `SEIFERT_BACKSTOP_MARGIN_MS`
 * when the deployment sets `backstopMargin`, and `SEIFERT_REGISTRY` / `SEIFERT_REGISTRY_SHA256`,
 * the compiled stack registry's content-addressed object.
 */
export const PLATFORM_ID = "aws";

/** Environment names the platform sets itself (`runtime.ts` reads them). */
export const ENV = {
  roles: "SEIFERT_ROLES",
  deployment: "SEIFERT_DEPLOYMENT",
  sources: "SEIFERT_SOURCES",
  executors: "SEIFERT_EXECUTORS",
  notifier: "SEIFERT_NOTIFIER",
  issuers: "SEIFERT_ISSUERS",
  proxyAuth: "SEIFERT_PROXY_AUTH",
  backstopMargin: "SEIFERT_BACKSTOP_MARGIN_MS",
  registry: "SEIFERT_REGISTRY",
  registrySha256: "SEIFERT_REGISTRY_SHA256",
} as const;

/** Lambda limits a function's environment to 4 KB, names included; the sign-in settings get 3 KB. */
export const LAMBDA_ENVIRONMENT_LIMIT_BYTES = 4096;
export const MAX_AUTH_SETTINGS_BYTES = 3072;
/** A reference's value is unknown at validation: assume this many bytes. */
const REFERENCE_BYTES = 256;

/** The adapters this platform composes, by slot. */
const SUPPORTED: Record<string, readonly string[]> = {
  store: ["store-dynamodb"],
  orchestrator: ["orchestrator-sfn"],
  executors: ["executor-ecs", "executor-lambda"],
  sources: ["source-github-app", "source-s3"],
  blob: ["blob-s3"],
  vault: ["vault-kms"],
  signer: ["signer-aws-kms"],
  notifier: ["notifier-eventbridge", "notifier-github-pr"],
  audit: ["audit-s3"],
};
/** Optional ports whose slices are not built yet. */
const LATER: Record<string, string> = { reviewer: "S11" };

const role = z.enum(FUNCTION_ROLES);
const LOG_RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827,
  2192, 2557, 2922, 3288, 3653,
];
export const configSchema = z.strictObject({
  roles: z.array(role).min(1),
  split: z.array(role),
  http: z.array(role).optional(),
  settings: z
    .partialRecord(
      role,
      z.strictObject({
        memoryMb: z.number().int().min(128).max(10240).optional(),
        timeoutSec: z.number().int().min(1).max(900).optional(),
        architecture: z.enum(["x86_64", "arm64"]).optional(),
      }),
    )
    .optional(),
  runtime: z.enum(["nodejs22.x", "nodejs24.x"]).default("nodejs22.x"),
  logRetentionDays: z
    .number()
    .int()
    .refine((days) => LOG_RETENTION_DAYS.includes(days), {
      message: "must be a CloudWatch Logs retention period",
    })
    .default(30),
  /** The HTTP API's default route throttle. */
  apiThrottle: z
    .strictObject({
      burst: z.number().int().min(1).max(5000).optional(),
      rate: z.number().min(1).max(10000).optional(),
    })
    .optional(),
});
export type Config = z.input<typeof configSchema>;

const DEFAULTS: Record<
  string,
  { memoryMb: number; timeoutSec: number; architecture: "arm64" | "x86_64" }
> = {
  api: { memoryMb: 512, timeoutSec: 29, architecture: "arm64" },
  // A step reads and writes a few records; Finalize may wait on ECS.
  steps: { memoryMb: 512, timeoutSec: 120, architecture: "arm64" },
  dashboard: { memoryMb: 512, timeoutSec: 29, architecture: "arm64" },
};

function settingsOf(fn: DeploymentFunction): (typeof DEFAULTS)[string] {
  const base = DEFAULTS[fn.roles[0] ?? "api"] ?? DEFAULTS.api;
  const own = fn.settings as Partial<(typeof DEFAULTS)[string]>;
  return {
    memoryMb: own.memoryMb ?? base?.memoryMb ?? 512,
    timeoutSec: Math.max(
      own.timeoutSec ?? 0,
      ...fn.roles.map((r) => DEFAULTS[r]?.timeoutSec ?? 0),
    ),
    architecture: own.architecture ?? base?.architecture ?? "arm64",
  };
}

/** The functions this platform deploys: every role but the runner's. */
function controlPlane(view: DeploymentView): DeploymentFunction[] {
  return view.functions.filter((fn) => !fn.roles.includes("runner"));
}

/** `SEIFERT_SOURCES`: each `sources` key's adapter and config, with the App key's secret. */
function sourcesValue(view: DeploymentView): InfraValue {
  return Object.fromEntries(
    (view.selections ?? [])
      .filter((selection) => selection.kind === "source")
      .map((selection) => [
        selection.path.slice("source-".length),
        {
          adapter: selection.id,
          config: {
            ...(selection.config as Record<string, InfraValue>),
            ...(selection.id === "source-github-app"
              ? { privateKeySecret: output(selection.path, "secret_arn") }
              : {}),
          },
        },
      ]),
  );
}

/** `SEIFERT_EXECUTORS`: each executor's adapter and the settings its module renders. */
function executorsValue(view: DeploymentView): InfraValue {
  return Object.fromEntries(
    (view.selections ?? [])
      .filter((selection) => selection.kind === "executor")
      .map((selection) => [
        selection.path.slice("executor-".length),
        {
          adapter: selection.id,
          settings: output(selection.path, "run_task_settings"),
          maxTimeoutSec:
            (selection.config as { maxTimeoutSec?: number }).maxTimeoutSec ??
            (selection.id === "executor-lambda" ? 840 : 86400),
        },
      ]),
  );
}

function environmentOf(
  fn: DeploymentFunction,
  view: DeploymentView,
): Record<string, InfraValue> {
  const environment: Record<string, InfraValue> = {
    [ENV.deployment]: view.name ?? "",
  };
  for (const item of fn.envBindings)
    environment[item.binding.name] = item.binding.value;
  const margin = view.settings?.backstopMargin;
  if (margin !== undefined)
    environment[ENV.backstopMargin] = String(parseDuration(margin));
  return environment;
}

function jsonEnvironmentOf(
  fn: DeploymentFunction,
  view: DeploymentView,
): Record<string, InfraValue> {
  const environment: Record<string, InfraValue> = {
    [ENV.sources]: sourcesValue(view),
  };
  if (fn.roles.includes("steps")) {
    environment[ENV.executors] = executorsValue(view);
    // The workflow announces approval and job events (the Notify step).
    const notifier = (view.selections ?? []).find(
      (selection) => selection.kind === "notifier",
    );
    if (notifier)
      environment[ENV.notifier] = {
        adapter: notifier.id,
        config: notifier.config as Record<string, InfraValue>,
      };
  }
  if (fn.roles.includes("api") && view.settings?.issuers !== undefined)
    environment[ENV.issuers] = view.settings.issuers as unknown as InfraValue;
  if (fn.roles.includes("dashboard") && view.settings?.proxyAuth !== undefined)
    environment[ENV.proxyAuth] = view.settings
      .proxyAuth as unknown as InfraValue;
  return environment;
}

/** Bytes a value takes in the environment, a reference counted at {@link REFERENCE_BYTES}. */
function valueBytes(value: unknown): number {
  if (typeof value === "string") return new TextEncoder().encode(value).length;
  const placeholder = "x".repeat(REFERENCE_BYTES);
  const walk = (v: unknown): unknown =>
    isInfraRef(v)
      ? placeholder
      : Array.isArray(v)
        ? v.map(walk)
        : v !== null && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
          : v;
  return new TextEncoder().encode(JSON.stringify(walk(value))).length;
}

/** The environment of every function, for the size budget (module-set names included). */
export function environmentBytes(view: DeploymentView): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const fn of controlPlane(view)) {
    let total =
      ENV.roles.length +
      fn.roles.join(",").length +
      ENV.registry.length +
      // s3://<bucket>/registry/<64 hex>.json
      5 +
      63 +
      10 +
      64 +
      5 +
      ENV.registrySha256.length +
      64;
    for (const [name, value] of Object.entries({
      ...environmentOf(fn, view),
      ...jsonEnvironmentOf(fn, view),
    }))
      total += name.length + valueBytes(value);
    sizes.set(fn.id, total);
  }
  return sizes;
}

function slotIssues(deployment: DeploymentConfig): DeploymentValidationIssue[] {
  const issues: DeploymentValidationIssue[] = [];
  const check = (path: string, id: string, slot: string) => {
    const allowed = SUPPORTED[slot];
    if (Object.hasOwn(UNSUPPORTED_EXECUTORS, id))
      issues.push({ path, message: UNSUPPORTED_EXECUTORS[id] as string });
    else if (allowed && !allowed.includes(id))
      issues.push({
        path,
        message: `The aws platform composes ${allowed.join(" or ")} here, not ${id}`,
      });
  };
  for (const slot of [
    "store",
    "orchestrator",
    "blob",
    "vault",
    "signer",
    "notifier",
    "audit",
  ]) {
    const selection = (
      deployment as unknown as Record<string, { manifest: { id: string } }>
    )[slot];
    if (selection) check(slot, selection.manifest.id, slot);
  }
  for (const [slot, port] of Object.entries(LATER))
    if ((deployment as unknown as Record<string, unknown>)[slot] !== undefined)
      issues.push({
        path: slot,
        message: `The ${slot} port is not built until ${port}`,
      });
  for (const [key, selection] of Object.entries(deployment.executors))
    check(`executors.${key}`, selection.manifest.id, "executors");
  for (const [key, selection] of Object.entries(deployment.sources))
    check(`sources.${key}`, selection.manifest.id, "sources");
  // Executors share the runner's job role (`<deployment>-runner-job`, which the platform's module
  // creates trusting each executor's base role), but each executor module names its own resources
  // after the deployment (the `<deployment>-runner` cluster or function): one of each adapter.
  const seen = new Map<string, string>();
  for (const [key, selection] of Object.entries(deployment.executors)) {
    const id = selection.manifest.id;
    const first = seen.get(id);
    if (first !== undefined)
      issues.push({
        path: `executors.${key}`,
        message: `The aws platform runs one ${id} executor (executors.${first} is one): its module names its resources after the deployment`,
      });
    else seen.set(id, key);
  }
  for (const issue of stateMachineIssues(
    Object.fromEntries(
      Object.entries(deployment.executors).map(([key, selection]) => [
        key,
        { id: selection.manifest.id, runTask: {} },
      ]),
    ),
  ))
    if (!issues.some((existing) => existing.path === issue.path))
      issues.push(issue);
  return issues;
}

function roleIssues(config: z.output<typeof configSchema>) {
  const issues: DeploymentValidationIssue[] = [];
  for (const required of ["api", "steps", "runner"] as const)
    if (!config.roles.includes(required))
      issues.push({
        path: "platform.config.roles",
        message: `The aws platform deploys the ${required} role: the control plane needs api, steps and runner`,
      });
  if (config.roles.includes("reviewer"))
    issues.push({
      path: "platform.config.roles",
      message: "The reviewer role is not built until S11",
    });
  if (config.roles.includes("api") && !(config.http ?? []).includes("api"))
    issues.push({
      path: "platform.config.http",
      message: "The api role is served over HTTP (the HTTP API in front of it)",
    });
  if ((config.http ?? []).includes("dashboard"))
    issues.push({
      path: "platform.config.http",
      message:
        "The dashboard is not exposed until S10 (the ALB or Verified Access in front of it)",
    });
  return issues;
}

/** Authentication settings travel through Terraform: literals, variables and the signer's keys. */
function authIssues(deployment: DeploymentConfig): DeploymentValidationIssue[] {
  const issues: DeploymentValidationIssue[] = [];
  const walk = (value: unknown, path: string) => {
    if (isEnvRef(value))
      issues.push({
        path,
        message:
          "The aws platform renders the authentication settings into the functions' environment with Terraform: use a literal or variable(), not env()",
      });
    else if (isInfraRef(value)) return;
    else if (Array.isArray(value))
      for (const [i, item] of value.entries()) walk(item, `${path}.${i}`);
    else if (value !== null && typeof value === "object")
      for (const [key, item] of Object.entries(value))
        walk(item, path ? `${path}.${key}` : key);
  };
  walk(rawAuthSettings(deployment), "");
  for (const key of ["issuers", "proxyAuth"] as const)
    if (deployment[key] !== undefined) {
      const own = new TextEncoder().encode(
        JSON.stringify(withoutReferences(deployment[key])),
      ).length;
      if (own > MAX_AUTH_SETTINGS_BYTES)
        issues.push({
          path: key,
          message: `${key} serializes to ${own} bytes, more than the ${MAX_AUTH_SETTINGS_BYTES} a function's environment can spare (Lambda allows 4 KB in all): use fewer issuers, fewer or shorter grants, or a key URL instead of inline keys`,
        });
    }
  return issues;
}

/**
 * Each executor's stop path needs more than the 1m floor (ARCHITECTURE.md, "Timeouts"): the
 * deployment's margin must cover every executor's `minBackstopMarginSec` (ECS and Lambda: 240 s).
 */
function marginIssues(
  deployment: DeploymentConfig,
): DeploymentValidationIssue[] {
  if (deployment.backstopMargin === undefined) return [];
  const margin = parseDuration(deployment.backstopMargin) ?? 0;
  const issues: DeploymentValidationIssue[] = [];
  for (const [key, selection] of Object.entries(deployment.executors)) {
    const needed = selection.manifest.capabilities.minBackstopMarginSec;
    if (typeof needed === "number" && margin < needed * 1000)
      issues.push({
        path: "backstopMargin",
        message: `${margin / 1000}s is below the ${needed}s executors.${key} (${selection.manifest.id}) needs to stop a run before the lease expires${selection.manifest.id === "executor-ecs" ? ` (exit grace 60 s, stopTimeout ${ECS_MIN_BACKSTOP_MARGIN_SEC - 120} s, Finalize's checks 60 s)` : ""}`,
      });
  }
  return issues;
}

/** Every check of the aws platform on a structurally valid deployment, by setting path. */
export function deploymentIssues(
  deployment: DeploymentConfig,
): DeploymentValidationIssue[] {
  const parsed = configSchema.safeParse(deployment.platform.config);
  if (!parsed.success)
    return parsed.error.issues.map((issue) => ({
      path: ["platform", "config", ...issue.path.map(String)].join("."),
      message: issue.message,
    }));
  return [
    ...roleIssues(parsed.data),
    ...slotIssues(deployment),
    ...authIssues(deployment),
    ...marginIssues(deployment),
  ];
}

/** The environment budget needs the derived view, so it is checked when the inputs are built. */
function assertEnvironmentFits(view: DeploymentView): void {
  for (const [id, bytes] of environmentBytes(view))
    if (bytes > LAMBDA_ENVIRONMENT_LIMIT_BYTES)
      throw new Error(
        `The ${id} function's environment would be about ${bytes} bytes (references counted as ${REFERENCE_BYTES}); Lambda allows ${LAMBDA_ENVIRONMENT_LIMIT_BYTES} in all`,
      );
}

export const manifest: PlatformManifest<Config> = {
  id: PLATFORM_ID,
  kind: "platform",
  runtime: "node",
  compute: "function",
  configSchema,
  capabilities: {},
  runtimes: ["node"],
  requires: [],
  provides: ["aws-credentials"],
  authorization: "iam",
  bindingKinds: ["env", "secret"],
  // Resource names `<deployment>-runner-job` and `<deployment>-<function id>` fit IAM's 64.
  maxDeploymentNameLength: 32,
  deploymentNameStartsWithLetter: true,
  reservedBindings: [
    "AWS_*",
    "LAMBDA_*",
    "_HANDLER",
    "TZ",
    ...Object.values(ENV),
  ],
  deploymentIssues,
};

/**
 * HCL module contract (`infra/modules/aws/lambda-app`): one function per control-plane physical
 * function (`<deployment>-<id>`, the ZIP `seifert build` wrote), its role with the derived
 * policies, the stack registry object (`artifact(REGISTRY_ARTIFACT)`, the file `seifert infra
 * generate` writes) in the blob bucket, and the api function behind an HTTP API. Outputs: the
 * API's URL, the functions' names and ARNs, their roles, the registry's key.
 */
export const infra: InfraDescriptor<Config> = {
  module: {
    provider: "aws",
    component: "lambda-app",
    outputs: {
      api_url: "string",
      function_names: { map: "string" },
      function_arns: { map: "string" },
      role_arns: { map: "string" },
      registry_key: "string",
      runner_job_role_arn: "string",
    },
  },
  inputs: (config, view) => {
    const parsed = configSchema.parse(config);
    assertEnvironmentFits(view);
    const functions = controlPlane(view);
    return {
      name: deploymentValue("name"),
      tags: deploymentValue("tags"),
      protection: deploymentValue("protection"),
      runtime: parsed.runtime,
      log_retention_days: parsed.logRetentionDays,
      functions: Object.fromEntries(
        functions.map((fn) => {
          const settings = settingsOf(fn);
          return [
            fn.id,
            {
              roles: [...fn.roles],
              http: [...fn.http],
              artifact: fn.artifact,
              memory_mb: settings.memoryMb,
              timeout_sec: settings.timeoutSec,
              architecture: settings.architecture,
              environment: environmentOf(fn, view),
              policies: fn.policies.flatMap((grant) =>
                grant.policyOutput ? [grant.policyOutput] : [],
              ),
              secret_reads: fn.secretReads.map((read) => read.identifier),
            },
          ];
        }),
      ),
      json_environment: Object.fromEntries(
        functions.map((fn) => [fn.id, jsonEnvironmentOf(fn, view)]),
      ),
      registry: {
        file: artifact(REGISTRY_ARTIFACT),
        bucket: output("blob", "bucket_name"),
      },
      // The runner's job role, shared by the executors (S9): it trusts each executor's base role
      // and holds the runner role's derived policies.
      runner_base_role_arns: (view.selections ?? [])
        .filter((selection) => selection.kind === "executor")
        .map((selection) => output(selection.path, "base_role_arn")),
      runner_job_policies: view.functions
        .filter((fn) => fn.roles.includes("runner"))
        .flatMap((fn) =>
          fn.policies.flatMap((grant) =>
            grant.policyOutput ? [grant.policyOutput] : [],
          ),
        ),
      ...(parsed.apiThrottle
        ? { api_throttle: { ...parsed.apiThrottle } }
        : {}),
    };
  },
  resources: {},
  capabilities: {},
  bindings: [],
};

/** The platform selection of an AWS deployment. */
export function awsPlatform(config: Config): PlatformSelection {
  return {
    manifest: manifest as PlatformManifest,
    infra: infra as InfraDescriptor<unknown>,
    config: configSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-platform-aws",
  };
}
