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
  isTestOnlyBackend,
  LOCAL_DEV_ISSUER,
  output,
  type PlatformManifest,
  type PlatformSelection,
  parseDuration,
  REFERENCE_ENV,
  REGISTRY_ARTIFACT,
  rawAuthSettings,
  UNSUPPORTED_EXECUTORS,
  variable,
  withoutReferences,
} from "@moriyoshi/seifert-core";
import { ECS_MIN_BACKSTOP_MARGIN_SEC } from "@moriyoshi/seifert-executor-ecs/deployment";
import { stateMachineIssues } from "@moriyoshi/seifert-orchestrator-sfn";
import { hostedFunctionName } from "@moriyoshi/seifert-reviewer-lambda/deployment";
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
 * `SEIFERT_REVIEWERS` (steps: each managed reviewer's adapter and config, S11a), `SEIFERT_API_URL`
 * (steps, set by `lambda-app`: where reviewers deliver verdicts), `SEIFERT_REVIEWER_KEYS` and
 * `SEIFERT_SIGNER_JWKS` (api: the reviewers' verdict keys, the signer's public keys),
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
  reviewers: "SEIFERT_REVIEWERS",
  reviewerKeys: "SEIFERT_REVIEWER_KEYS",
  signerJwks: "SEIFERT_SIGNER_JWKS",
  apiUrl: "SEIFERT_API_URL",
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
  reviewers: ["reviewer-lambda", "reviewer-http"],
};

const role = z.enum(FUNCTION_ROLES);
const LOG_RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827,
  2192, 2557, 2922, 3288, 3653,
];
/** A literal or a config reference (`variable()`), rendered by Terraform. */
const refOr = <T extends z.ZodType>(schema: T) =>
  z.union([schema, z.custom<InfraValue>((value) => isInfraRef(value))]);
const httpsUrl = z
  .string()
  .regex(/^https:\/\/[^/?#@]+(\/[^?#]*)?$/, "an https URL");
/**
 * The dashboard behind an existing ALB listener (S10, `alb-lambda-target`): `auth` signs users in
 * at the load balancer (`oidc` with its client secret as a `variable()`, or `cognito`), with
 * `proxyAuth.preset: aws-alb`; `forward-only` puts Verified Access in front of an internal ALB
 * (`proxyAuth.preset: aws-verified-access`; the Verified Access instance, trust provider and
 * endpoint are the operator's: TODO(Later) a `verified-access` module).
 */
const dashboardSchema = z.strictObject({
  alb: z.strictObject({
    listenerArn: refOr(
      z
        .string()
        .regex(
          /^arn:aws(-cn|-us-gov)?:elasticloadbalancing:[a-z0-9-]+:[0-9]{12}:listener\/app\/[A-Za-z0-9-]{1,32}\/[0-9a-f]{16}\/[0-9a-f]{16}$/,
          "an Application Load Balancer listener ARN",
        ),
    ),
    host: z
      .string()
      .regex(
        /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/,
        "a lower-case DNS host name",
      ),
    priority: z.number().int().min(1).max(49999),
    auth: z.union([
      z.literal("forward-only"),
      z.strictObject({
        oidc: z.strictObject({
          issuer: httpsUrl,
          authorizationEndpoint: httpsUrl,
          tokenEndpoint: httpsUrl,
          userInfoEndpoint: httpsUrl,
          clientId: z.string().min(1),
          scope: z.string().min(1).optional(),
          /**
           * The name of a variable declared `sensitive: true` holding the client secret: a
           * literal would sit in the deployment file. It goes into the listener rule, and so into
           * the Terraform state.
           */
          clientSecretVariable: z
            .string()
            .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
        }),
      }),
      z.strictObject({
        cognito: z.strictObject({
          userPoolArn: z.string().min(1),
          clientId: z.string().min(1),
          domain: z.string().min(1),
        }),
      }),
    ]),
  }),
});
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
  /** The dashboard's exposure (S10). */
  dashboard: dashboardSchema.optional(),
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
  // A hosted reference reviewer (S11b): a review ends, and delivers, before Lambda's 15 minutes.
  reviewer: { memoryMb: 512, timeoutSec: 900, architecture: "arm64" },
};

/** A role's settings when it is its own function (the reviewer's, S11b). */
function settingsOfRole(
  config: z.output<typeof configSchema>,
  role: string,
): (typeof DEFAULTS)[string] {
  const base = DEFAULTS[role] ?? (DEFAULTS.api as (typeof DEFAULTS)[string]);
  const own = config.settings?.[role as keyof typeof config.settings] ?? {};
  return {
    memoryMb: own.memoryMb ?? base.memoryMb,
    timeoutSec: own.timeoutSec ?? base.timeoutSec,
    architecture: own.architecture ?? base.architecture,
  };
}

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

/**
 * The control-plane functions `lambda-app` deploys: every role but the runner's (the executors run
 * it) and the reviewer's (each hosted reference reviewer is its own function, S11b).
 */
function controlPlane(view: DeploymentView): DeploymentFunction[] {
  return view.functions.filter(
    (fn) => !fn.roles.includes("runner") && !fn.roles.includes("reviewer"),
  );
}

/** A reviewer selection that names a reference reviewer the deployment hosts (S11b). */
const isHostedReviewer = (selection: { id: string; config: unknown }) =>
  selection.id === "reviewer-lambda" &&
  (selection.config as { reference?: unknown }).reference !== undefined;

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

/**
 * `SEIFERT_REVIEWERS` (steps): each managed reviewer's adapter and how to reach it, without its
 * keys, evaluation policy or record; `SEIFERT_REVIEWER_KEYS` (api): each one's verdict keys.
 */
function reviewersValue(view: DeploymentView): Record<string, InfraValue> {
  return Object.fromEntries(
    (view.selections ?? [])
      .filter((selection) => selection.kind === "reviewer")
      .map((selection) => {
        const {
          evaluation: _e,
          evaluationPolicy: _p,
          verdictKeys: _k,
          // A hosted reviewer's model and hosting settings are its function's, not steps'.
          reference: _r,
          apiKeySecretArn: _a,
          subnetIds: _s,
          securityGroupIds: _g,
          ...config
        } = selection.config as Record<string, InfraValue>;
        return [
          selection.path.slice("reviewer-".length),
          {
            adapter: selection.id,
            config: isHostedReviewer(selection)
              ? {
                  ...config,
                  // Same account and region as the control plane: a literal name keeps the
                  // steps function's environment small.
                  functionName: hostedFunctionName(
                    view.name ?? "",
                    selection.path.slice("reviewer-".length),
                  ),
                }
              : config,
          },
        ];
      }),
  );
}
function reviewerKeysValue(view: DeploymentView): Record<string, InfraValue> {
  return Object.fromEntries(
    (view.selections ?? [])
      .filter((selection) => selection.kind === "reviewer")
      .map((selection) => [
        selection.path.slice("reviewer-".length),
        isHostedReviewer(selection)
          ? output(selection.path, "verdict_jwks")
          : (selection.config as { verdictKeys: InfraValue }).verdictKeys,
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
    // The Review step calls the managed reviewers (S11a); their evaluation records stay behind:
    // the registry compile checked them.
    const reviewers = reviewersValue(view);
    if (Object.keys(reviewers).length) environment[ENV.reviewers] = reviewers;
  }
  if (fn.roles.includes("api") && view.settings?.issuers !== undefined)
    environment[ENV.issuers] = view.settings.issuers as unknown as InfraValue;
  if (fn.roles.includes("api")) {
    // Verdicts are checked here against each reviewer's keys; the signer's keys are published.
    const keys = reviewerKeysValue(view);
    if (Object.keys(keys).length) environment[ENV.reviewerKeys] = keys;
    if (
      (view.selections ?? []).some((selection) => selection.kind === "signer")
    )
      environment[ENV.signerJwks] = output("signer", "public_jwks");
  }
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
  for (const [key, selection] of Object.entries(deployment.reviewers ?? {}))
    check(`reviewers.${key}`, selection.manifest.id, "reviewers");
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

function roleIssues(
  config: z.output<typeof configSchema>,
  deployment: DeploymentConfig,
) {
  const issues: DeploymentValidationIssue[] = [];
  for (const required of ["api", "steps", "runner"] as const)
    if (!config.roles.includes(required))
      issues.push({
        path: "platform.config.roles",
        message: `The aws platform deploys the ${required} role: the control plane needs api, steps and runner`,
      });
  // The reviewer role hosts reference reviewers (S11b): one function per `reviewer-lambda` with a
  // `reference` block, so the role and such reviewers go together.
  const hosted = Object.values(deployment.reviewers ?? {}).some((selection) =>
    isHostedReviewer({ id: selection.manifest.id, config: selection.config }),
  );
  if (config.roles.includes("reviewer") && !hosted)
    issues.push({
      path: "platform.config.roles",
      message:
        "The reviewer role hosts reference reviewers: give a reviewers entry reviewer-lambda with reference, or drop the role",
    });
  if (config.roles.includes("api") && !(config.http ?? []).includes("api"))
    issues.push({
      path: "platform.config.http",
      message: "The api role is served over HTTP (the HTTP API in front of it)",
    });
  const exposed = (config.http ?? []).includes("dashboard");
  if (exposed && !config.roles.includes("dashboard"))
    issues.push({
      path: "platform.config.http",
      message:
        "The dashboard is served over HTTP only when the dashboard role is deployed",
    });
  if (exposed !== (config.dashboard !== undefined))
    issues.push({
      path: "platform.config.dashboard",
      message: exposed
        ? "An exposed dashboard needs dashboard.alb: the listener it is reached through (the aws platform gives it no function URL)"
        : "dashboard.alb exposes the dashboard: list dashboard in http too",
    });
  if (config.roles.includes("dashboard") && !exposed)
    issues.push({
      path: "platform.config.http",
      message:
        "The dashboard role is reached only through the load balancer: list dashboard in http and set dashboard.alb",
    });
  return issues;
}

const LISTENER =
  /^arn:aws(?:-cn|-us-gov)?:elasticloadbalancing:([a-z0-9-]+):([0-9]{12}):listener\/app\/([A-Za-z0-9-]+)\/([0-9a-f]{16})\//;
const LOAD_BALANCER =
  /^arn:aws(?:-cn|-us-gov)?:elasticloadbalancing:([a-z0-9-]+):([0-9]{12}):loadbalancer\/app\/([A-Za-z0-9-]+)\/([0-9a-f]{16})$/;

/**
 * The dashboard's proxy must match its exposure: `aws-alb` with sign-in at the load balancer,
 * `aws-verified-access` with forward-only; the standalone platform's `dev` preset and the other
 * presets (proxies the aws platform does not put in front) are refused.
 */
function dashboardIssues(
  config: z.output<typeof configSchema>,
  deployment: DeploymentConfig,
): DeploymentValidationIssue[] {
  const raw = deployment.proxyAuth as
    | { preset?: string; signer?: unknown; recentAuth?: { source?: string } }
    | undefined;
  const issues: DeploymentValidationIssue[] = [];
  if (raw?.preset === "dev")
    issues.push({
      path: "proxyAuth.preset",
      message:
        "The dev preset is the standalone platform's development proxy; the aws platform never accepts it",
    });
  const alb = config.dashboard?.alb;
  if (alb && alb.auth !== "forward-only" && "oidc" in alb.auth) {
    const name = alb.auth.oidc.clientSecretVariable;
    const declared = deployment.variables?.[name];
    if (!declared?.sensitive || declared.type !== "string")
      issues.push({
        path: "platform.config.dashboard.alb.auth.oidc.clientSecretVariable",
        message: `must name a variable declared { type: "string", sensitive: true } (${name} is ${declared ? "not" : "not declared"})`,
      });
  }
  if (!alb || !raw) return issues;
  const forwardOnly = alb.auth === "forward-only";
  const expected = forwardOnly ? "aws-verified-access" : "aws-alb";
  if (raw.preset !== expected && raw.preset !== "dev")
    issues.push({
      path: "proxyAuth.preset",
      message: forwardOnly
        ? "A forward-only dashboard is fronted by Verified Access: proxyAuth.preset must be aws-verified-access"
        : "A dashboard signed in at the ALB is asserted by the ALB: proxyAuth.preset must be aws-alb",
    });
  if (raw.recentAuth?.source === "proxy-session" && forwardOnly)
    issues.push({
      path: "proxyAuth.recentAuth.source",
      message:
        "proxy-session bounds the ALB's own session; behind Verified Access use claims",
    });
  // The assertion's signer is the listener's load balancer: when both are literals they must agree.
  const listener =
    typeof alb.listenerArn === "string" ? LISTENER.exec(alb.listenerArn) : null;
  const signer =
    typeof raw.signer === "string" ? LOAD_BALANCER.exec(raw.signer) : null;
  if (
    !forwardOnly &&
    listener &&
    signer &&
    listener.slice(1).join("/") !== signer.slice(1).join("/")
  )
    issues.push({
      path: "proxyAuth.signer",
      message: `is not the load balancer of platform.config.dashboard.alb.listenerArn (${listener[3]}/${listener[4]})`,
    });
  return issues;
}

/** Authentication settings travel through Terraform: literals, variables and the signer's keys. */
function authIssues(deployment: DeploymentConfig): DeploymentValidationIssue[] {
  const issues: DeploymentValidationIssue[] = [];
  for (const [i, issuer] of (deployment.issuers ?? []).entries())
    if ((issuer as { issuer?: unknown }).issuer === LOCAL_DEV_ISSUER)
      issues.push({
        path: `issuers.${i}.issuer`,
        message:
          "The local issuer is the standalone platform's development issuer (its key is a file on the developer's machine); the aws platform never accepts it",
      });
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

/**
 * Managed reviewers (S11a): an HMAC key comes from Secrets Manager here (a runtime `key` is the
 * standalone platform's), and `auth: signature` needs the deployment's signer (`signer-aws-kms`),
 * whose public keys the api serves at `GET /v1/keys` and whose `sign` grant goes to steps.
 * Verdicts come back to the api, so the api role is required (it always is here).
 */
function reviewerIssues(
  deployment: DeploymentConfig,
  roles: readonly string[],
): DeploymentValidationIssue[] {
  const issues: DeploymentValidationIssue[] = [];
  for (const [key, selection] of Object.entries(deployment.reviewers ?? {})) {
    const own = (selection.config ?? {}) as { key?: unknown; auth?: unknown };
    if (selection.manifest.id === "reviewer-http" && own.key !== undefined)
      issues.push({
        path: `reviewers.${key}.config.key`,
        message:
          "The aws platform reads the HMAC key from Secrets Manager: set keySecretArn instead of a runtime key",
      });
    const reference = (
      selection.config as { reference?: { backend?: unknown } }
    ).reference;
    if (reference !== undefined && isTestOnlyBackend(reference.backend))
      issues.push({
        path: `reviewers.${key}.config.reference.backend`,
        message:
          "claude-cli is a test-only backend (the local Claude Code CLI): the aws platform never deploys it; use anthropic or bedrock",
      });
    if (
      reference !== undefined &&
      selection.manifest.id === "reviewer-lambda"
    ) {
      if (!roles.includes("reviewer"))
        issues.push({
          path: `reviewers.${key}.config.reference`,
          message:
            "A hosted reference reviewer is the reviewer role's: list reviewer in platform.config.roles and platform.config.split",
        });
      const limit = settingsOfRole(
        deployment.platform.config as z.output<typeof configSchema>,
        "reviewer",
      ).timeoutSec;
      const timeoutSec = (selection.config as { timeoutSec?: number })
        .timeoutSec;
      if (timeoutSec !== undefined && timeoutSec > limit)
        issues.push({
          path: `reviewers.${key}.config.timeoutSec`,
          message: `A hosted reviewer's review ends with its function: at most ${limit} s (platform.config.settings.reviewer.timeoutSec, 900 at most)`,
        });
      const name = hostedFunctionName(deployment.name, key);
      if (name.length > 64)
        issues.push({
          path: `reviewers.${key}`,
          message: `The hosted reviewer's function and role would be named ${name} (${name.length} characters); Lambda and IAM allow 64: use a shorter deployment or reviewer name`,
        });
    }
    if (own.auth === "signature" && deployment.signer === undefined)
      issues.push({
        path: `reviewers.${key}.config.auth`,
        message:
          "auth: signature signs requests with the deployment's signer: add signer (signer-aws-kms), or use auth: hmac",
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
    ...roleIssues(parsed.data, deployment),
    ...dashboardIssues(parsed.data, deployment),
    ...slotIssues(deployment),
    ...reviewerIssues(deployment, parsed.data.roles),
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
      dashboard_url: "string",
      dashboard_load_balancer_arn: "string",
    },
    // The dashboard's OIDC client secret (a sensitive variable) goes into the ALB's listener rule.
    sensitiveInputs: ["dashboard_oidc_client_secret"],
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
      ...dashboardInputs(parsed, view),
      ...hostedReviewerInputs(view),
    };
  },
  resources: {},
  capabilities: {},
  bindings: [],
};

/**
 * `reviewers` and `reviewer_json_environment` for `lambda-app` (S11b): each hosted reference
 * reviewer's function, built from the reviewer role's ZIP, with its environment (`REFERENCE_ENV`:
 * the reference block, Seifert's signer keys or the HMAC key's secret, the KMS verdict key and the
 * API key's secret, never key material) and the policy its `reviewer-lambda` module made.
 */
function hostedReviewerInputs(
  view: DeploymentView,
): Record<string, InfraValue> {
  const hosted = (view.selections ?? []).filter(
    (selection) => selection.kind === "reviewer" && isHostedReviewer(selection),
  );
  const fn = view.functions.find((candidate) =>
    candidate.roles.includes("reviewer"),
  );
  if (!hosted.length || !fn) return {};
  const settings = settingsOf(fn);
  const reviewers: Record<string, InfraValue> = {};
  const json: Record<string, InfraValue> = {};
  for (const selection of hosted) {
    const name = selection.path.slice("reviewer-".length);
    const config = selection.config as {
      auth: string;
      reference: InfraValue;
      keySecretArn?: string;
      apiKeySecretArn?: string;
      subnetIds?: string[];
      securityGroupIds?: string[];
    };
    reviewers[name] = {
      function_name: hostedFunctionName(view.name ?? "", name),
      artifact: fn.artifact,
      memory_mb: settings.memoryMb,
      timeout_sec: settings.timeoutSec,
      architecture: settings.architecture,
      environment: {
        [REFERENCE_ENV.name]: name,
        [REFERENCE_ENV.kmsKeyId]: output(selection.path, "verdict_key_arn"),
        ...(config.apiKeySecretArn
          ? { [REFERENCE_ENV.apiKeySecretArn]: config.apiKeySecretArn }
          : {}),
        ...(config.keySecretArn
          ? { [REFERENCE_ENV.hmacSecretArn]: config.keySecretArn }
          : {}),
      },
      policy: output(selection.path, "function_policy"),
      ...(config.subnetIds
        ? {
            subnet_ids: config.subnetIds,
            security_group_ids: config.securityGroupIds ?? [],
          }
        : {}),
    };
    json[name] = {
      [REFERENCE_ENV.reference]: config.reference,
      ...(config.auth === "signature"
        ? { [REFERENCE_ENV.requestJwks]: output("signer", "public_jwks") }
        : {}),
    };
  }
  return { reviewers, reviewer_json_environment: json };
}

/** `dashboard_alb` and its OIDC client secret for `lambda-app` (S10). */
function dashboardInputs(
  config: z.output<typeof configSchema>,
  view: DeploymentView,
): Record<string, InfraValue> {
  const alb = config.dashboard?.alb;
  if (!alb) return {};
  const recent = (
    view.settings?.proxyAuth as
      | { recentAuth?: { source?: string; maxAgeSec?: number } }
      | undefined
  )?.recentAuth;
  const auth = alb.auth;
  return {
    dashboard_alb: {
      listener_arn: alb.listenerArn,
      host: alb.host,
      priority: alb.priority,
      // proxy-session: the ALB's session is the recent sign-in bound (default 15 minutes).
      ...(recent?.source === "proxy-session"
        ? { session_timeout: recent.maxAgeSec ?? 900 }
        : {}),
      ...(auth === "forward-only"
        ? { forward_only: true }
        : "oidc" in auth
          ? {
              auth: {
                oidc: {
                  issuer: auth.oidc.issuer,
                  authorization_endpoint: auth.oidc.authorizationEndpoint,
                  token_endpoint: auth.oidc.tokenEndpoint,
                  user_info_endpoint: auth.oidc.userInfoEndpoint,
                  client_id: auth.oidc.clientId,
                  ...(auth.oidc.scope ? { scope: auth.oidc.scope } : {}),
                },
              },
            }
          : {
              auth: {
                cognito: {
                  user_pool_arn: auth.cognito.userPoolArn,
                  client_id: auth.cognito.clientId,
                  domain: auth.cognito.domain,
                },
              },
            }),
    },
    ...(auth !== "forward-only" && "oidc" in auth
      ? {
          dashboard_oidc_client_secret: variable(
            auth.oidc.clientSecretVariable,
          ),
        }
      : {}),
  };
}

/** The platform selection of an AWS deployment. */
export function awsPlatform(config: Config): PlatformSelection {
  return {
    manifest: manifest as PlatformManifest,
    infra: infra as InfraDescriptor<unknown>,
    config: configSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-platform-aws",
  };
}
