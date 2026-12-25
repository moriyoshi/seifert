import {
  type AdapterManifest,
  type AdapterSelection,
  type DeploymentView,
  deploymentValue,
  type InfraDescriptor,
  type InfraValue,
  isInfraRef,
  out,
  STATE_MACHINE_RUN,
} from "@moriyoshi/seifert-core";
import { z } from "zod";
import { statesInvokeArguments } from "./invoke.js";

/**
 * Lambda's cap on a function's timeout (900 s). The function's timeout is the executor's longest
 * job plus the workflow's exit grace (60 s), so a job may take at most 840 s: the runner's hard
 * deadline, its report and its exit fit before Lambda stops the invocation.
 */
export const LAMBDA_MAX_FUNCTION_TIMEOUT_SEC = 900;
export const LAMBDA_EXIT_GRACE_SEC = 60;
export const LAMBDA_MAX_TIMEOUT_SEC =
  LAMBDA_MAX_FUNCTION_TIMEOUT_SEC - LAMBDA_EXIT_GRACE_SEC;
/**
 * The least backstop margin a Lambda stack may have (ARCHITECTURE.md, "Timeouts"): the exit grace
 * (60 s), the cooperative stop (the runner's 10 s poll, a cancel grace of at most 90 s, the 10 s
 * kill grace and its report: 120 s) and Finalize's checks (60 s). Lambda's function timeout ends
 * the invocation in any case.
 */
export const LAMBDA_MIN_BACKSTOP_MARGIN_SEC = 60 + 120 + 60;

/** The placeholder in the state machine's `lambda:invoke` arguments the module replaces. */
export const STATES_INVOKE_TOKENS = {
  functionName: "@@SEIFERT_LAMBDA_FUNCTION_ARN@@",
} as const;

const LOG_RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827,
  2192, 2557, 2922, 3288, 3653,
];

export const selectionConfigSchema = z.strictObject({
  region: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .optional(),
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  /** The VPC of the function's security group. */
  vpcId: z.string().regex(/^vpc-[0-9a-f]{8,17}$/),
  /** Private subnets for the function; egress needs NAT or VPC endpoints. */
  subnets: z
    .array(z.string().regex(/^subnet-[0-9a-f]{8,17}$/))
    .min(1)
    .max(16),
  /** The runner image in ECR, pinned by digest (Lambda runs container images from ECR only). */
  image: z
    .string()
    .max(1024)
    .regex(
      /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?\/[^\s@:]+@sha256:[0-9a-f]{64}$/,
      "must be an ECR image pinned by digest (<account>.dkr.ecr.<region>.amazonaws.com/<repository>@sha256:<64 hex>)",
    ),
  memoryMiB: z.number().int().min(128).max(10240).default(2048),
  architecture: z.enum(["x86_64", "arm64"]).default("x86_64"),
  /**
   * The function's ephemeral storage (`/tmp`, the runner's work root; the rest of the file system
   * is read-only): 1024 to 10240 MiB. Terraform's data directory holds a copy of every provider.
   */
  ephemeralStorageMiB: z.number().int().min(1024).max(10240).default(4096),
  /** The longest job this executor accepts: at most 840 s (Lambda's 900 s less the exit grace). */
  maxTimeoutSec: z
    .number()
    .int()
    .min(60)
    .max(LAMBDA_MAX_TIMEOUT_SEC)
    .default(LAMBDA_MAX_TIMEOUT_SEC),
  /** As `executor-ecs`: HTTPS egress to `0.0.0.0/0` by default, narrowable to ranges and prefix lists. */
  egressCidrBlocks: z
    .array(z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/))
    .optional(),
  egressPrefixListIds: z
    .array(z.string().regex(/^pl-[0-9a-f]{8,17}$/))
    .optional(),
  /** Concurrent runner invocations reserved for (and limited to) this function. */
  reservedConcurrency: z.number().int().min(1).max(1000).optional(),
  logRetentionDays: z
    .number()
    .int()
    .refine((days) => LOG_RETENTION_DAYS.includes(days), {
      message: "must be a CloudWatch Logs retention period",
    })
    .default(30),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;
type ParsedConfig = z.output<typeof selectionConfigSchema>;

const baseManifest: AdapterManifest<SelectionConfig> = {
  id: "executor-lambda",
  kind: "executor",
  configSchema: selectionConfigSchema,
  capabilities: {
    maxTimeoutSec: LAMBDA_MAX_TIMEOUT_SEC,
    ephemeralDiskGiB: 4,
    network: "private-subnets",
    gracefulCancel: true,
    minBackstopMarginSec: LAMBDA_MIN_BACKSTOP_MARGIN_SEC,
  },
  runtimes: ["node"],
  requires: ["aws-credentials"],
  // `find`, `status` and `cancel` read and write the runner's records in the store, which the
  // steps role already may; Lambda itself is not asked.
  accessFreeCapabilities: ["control"],
};
export const manifest = baseManifest;

/**
 * The runner's static settings in the function's environment: the runner role's bindings (the
 * store table, the bucket, the vault's keys), the region and `SEIFERT_SOURCES` (as `executor-ecs`
 * sets them in its task definition). The job values come in each invocation's payload and
 * `SEIFERT_JOB_ROLE_ARN` from the module. Lambda allows 4 KB of environment in all.
 */
function runnerEnvironment(view: DeploymentView): Record<string, InfraValue> {
  const environment: Record<string, InfraValue> = {
    SEIFERT_REGION: deploymentValue("region"),
  };
  for (const fn of view.functions)
    if (fn.roles.includes("runner"))
      for (const item of fn.envBindings ?? [])
        environment[item.binding.name] = item.binding.value;
  const sources = Object.fromEntries(
    (view.selections ?? [])
      .filter((selection) => selection.kind === "source")
      .map((selection) => [
        selection.path.slice("source-".length),
        { adapter: selection.id, config: selection.config as InfraValue },
      ]),
  );
  const literal = (value: unknown): boolean =>
    isInfraRef(value)
      ? false
      : Array.isArray(value)
        ? value.every(literal)
        : value !== null && typeof value === "object"
          ? Object.values(value).every(literal)
          : true;
  if (!literal(sources))
    throw new Error(
      "sources: the runner reads its sources' config from the function's environment, so it must be literal (no references)",
    );
  environment.SEIFERT_SOURCES = JSON.stringify(sources);
  return environment;
}

/**
 * HCL module contract (`infra/modules/aws/lambda-runner`): the runner function (the runner image
 * as a container image from ECR, `package_type = Image`; timeout `maxTimeoutSec + 60` s, at most
 * 900; the configured memory and ephemeral storage, which is its only writable path, `/tmp`; in
 * the private subnets with a security group allowing HTTPS egress only; no asynchronous retries
 * and a maximum event age of 60 s), its log group, and its role: the runner's base identity, which
 * may only write its logs, manage its network interfaces and `sts:AssumeRole` plus
 * `sts:TagSession` on the deployment's job role (`<deployment>-runner-job`, owned by the
 * platform's module, which trusts the `base_role_arn` of every executor).
 *
 * Policies by capability: `run` (the state machine's role) is `lambda:InvokeFunction` on the
 * runner function; `control` needs no cloud access (the runner's records in the store). The
 * `run_task_settings` output (`{ functionName }`) reaches `steps` through the platform's
 * `SEIFERT_EXECUTORS`.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "lambda-runner",
    outputs: {
      function_name: "string",
      function_arn: "string",
      base_role_arn: "string",
      security_group_id: "string",
      log_group_name: "string",
      run_task_settings: "string",
      states_run_task: "json",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config, deployment) => {
    const parsed: ParsedConfig = selectionConfigSchema.parse(config);
    return {
      name: deploymentValue("name"),
      tags: deploymentValue("tags"),
      protection: deploymentValue("protection"),
      vpc_id: parsed.vpcId,
      subnet_ids: [...parsed.subnets],
      image: parsed.image,
      memory_mib: parsed.memoryMiB,
      architecture: parsed.architecture,
      ephemeral_storage_mib: parsed.ephemeralStorageMiB,
      timeout_sec: parsed.maxTimeoutSec + LAMBDA_EXIT_GRACE_SEC,
      log_retention_days: parsed.logRetentionDays,
      ...(parsed.reservedConcurrency === undefined
        ? {}
        : { reserved_concurrency: parsed.reservedConcurrency }),
      ...(parsed.egressCidrBlocks
        ? { egress_cidr_blocks: [...parsed.egressCidrBlocks] }
        : {}),
      ...(parsed.egressPrefixListIds
        ? { egress_prefix_list_ids: [...parsed.egressPrefixListIds] }
        : {}),
      // The same payload the adapter's `start` sends, with the job values as the state machine's
      // JSONata expressions; the module fills in its function's ARN.
      states_invoke_template: JSON.stringify(
        statesInvokeArguments(
          { functionName: STATES_INVOKE_TOKENS.functionName },
          STATE_MACHINE_RUN,
        ),
      ),
      environment: runnerEnvironment(deployment),
    };
  },
  resources: { primary: out("function_arn") },
  capabilities: {
    run: { primary: out("policies", "run", "primary") },
    control: { primary: null },
  },
  // No binding: the platform passes every executor's `run_task_settings` to `steps` in one value
  // (`SEIFERT_EXECUTORS`), and a function's environment is limited to 4 KB.
  bindings: [],
};

/** A Lambda executor of an AWS deployment, keyed under `executors`. */
export function lambdaExecutor(
  config: SelectionConfig,
): AdapterSelection<SelectionConfig> {
  const parsed = selectionConfigSchema.parse(config);
  return {
    manifest: {
      ...baseManifest,
      capabilities: {
        ...baseManifest.capabilities,
        maxTimeoutSec: parsed.maxTimeoutSec,
        ephemeralDiskGiB: Math.floor(parsed.ephemeralStorageMiB / 1024),
      },
    },
    infra,
    config: parsed,
    runtimeModule: "@moriyoshi/seifert-executor-lambda",
  };
}
