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
import { runTaskRequest, toStatesParameters } from "./run-task.js";

/** The environment binding that carries the module's run-task settings (JSON) to `steps`. */
export const ECS_RUNNER_BINDING = "SEIFERT_ECS_RUNNER";
/** Fargate allows at most 120 s between SIGTERM and SIGKILL; the module sets the maximum. */
export const ECS_STOP_TIMEOUT_SEC = 120;

/**
 * The least backstop margin an ECS stack may have (ARCHITECTURE.md, "Timeouts"): the runner's exit
 * grace after the hard deadline (60 s, the state's `TimeoutSeconds`), ECS's `stopTimeout` between
 * SIGTERM and SIGKILL (120 s) and Finalize's checks of the stopping task (60 s: four checks at the
 * state machine's default 15 s). A smaller margin lets the lease expire while the task may still
 * run.
 */
export const ECS_MIN_BACKSTOP_MARGIN_SEC = 60 + ECS_STOP_TIMEOUT_SEC + 60;

/**
 * Placeholders in the state machine's `ecs:runTask.sync` arguments for values only the module
 * knows (the cluster's ARN, the task definition family, the security group); the module replaces
 * them (`states_run_task`).
 */
export const STATES_RUN_TASK_TOKENS = {
  cluster: "@@SEIFERT_ECS_CLUSTER_ARN@@",
  taskDefinition: "@@SEIFERT_ECS_TASK_FAMILY@@",
  securityGroup: "@@SEIFERT_ECS_SECURITY_GROUP@@",
} as const;
/** The runner's container in the module's task definition. */
export const ECS_CONTAINER_NAME = "runner";

/** Fargate's valid memory sizes (MiB) per CPU size (units). */
const FARGATE_MEMORY: Record<
  number,
  { min: number; max: number; step: number }
> = {
  256: { min: 512, max: 2048, step: 512 },
  512: { min: 1024, max: 4096, step: 1024 },
  1024: { min: 2048, max: 8192, step: 1024 },
  2048: { min: 4096, max: 16384, step: 1024 },
  4096: { min: 8192, max: 30720, step: 1024 },
  8192: { min: 16384, max: 61440, step: 4096 },
  16384: { min: 32768, max: 122880, step: 8192 },
};

const LOG_RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827,
  2192, 2557, 2922, 3288, 3653,
];

export const selectionConfigSchema = z
  .strictObject({
    region: z
      .string()
      .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
      .optional(),
    endpoint: z.url().optional(),
    requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
    /** The VPC of the runner's security group. */
    vpcId: z.string().regex(/^vpc-[0-9a-f]{8,17}$/),
    /** Private subnets for the tasks; tasks get no public IP, so egress needs NAT or endpoints. */
    subnets: z
      .array(z.string().regex(/^subnet-[0-9a-f]{8,17}$/))
      .min(1)
      .max(16),
    /** The runner image, pinned by digest (the image `seifert build`'s `runner-image/` builds). */
    image: z
      .string()
      .max(1024)
      .regex(
        /^[^\s@]+@sha256:[0-9a-f]{64}$/,
        "must be pinned by digest (<repository>@sha256:<64 hex>)",
      ),
    cpu: z
      .number()
      .int()
      .refine((cpu) => Object.hasOwn(FARGATE_MEMORY, cpu), {
        message:
          "must be a Fargate CPU size: 256, 512, 1024, 2048, 4096, 8192 or 16384",
      })
      .default(1024),
    memoryMiB: z.number().int().default(2048),
    architecture: z.enum(["x86_64", "arm64"]).default("x86_64"),
    /** Fargate ephemeral storage: 21 to 200 GiB, the runner's `/tmp`. */
    ephemeralDiskGiB: z.number().int().min(21).max(200).default(21),
    /** The longest job this executor accepts; 24 h by default, at most 7 days. */
    maxTimeoutSec: z
      .number()
      .int()
      .min(60)
      .max(7 * 86400)
      .default(86400),
    /**
     * Where the runner may connect over HTTPS. A security group allows addresses, not host names:
     * `0.0.0.0/0` by default; narrow it to ranges and AWS prefix lists (the S3 gateway endpoint's)
     * where the network reaches the AWS endpoints privately. Host names (api.github.com,
     * codeload.github.com) need a proxy or a firewall in front (Later).
     */
    egressCidrBlocks: z
      .array(z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/))
      .min(0)
      .optional(),
    egressPrefixListIds: z
      .array(z.string().regex(/^pl-[0-9a-f]{8,17}$/))
      .optional(),
    logRetentionDays: z
      .number()
      .int()
      .refine((days) => LOG_RETENTION_DAYS.includes(days), {
        message: "must be a CloudWatch Logs retention period",
      })
      .default(30),
  })
  .superRefine((config, ctx) => {
    const range = FARGATE_MEMORY[config.cpu];
    if (
      range &&
      (config.memoryMiB < range.min ||
        config.memoryMiB > range.max ||
        (config.memoryMiB - range.min) % range.step !== 0)
    )
      ctx.addIssue({
        code: "custom",
        path: ["memoryMiB"],
        message: `Fargate with cpu ${config.cpu} takes ${range.min} to ${range.max} MiB in steps of ${range.step}`,
      });
  });
export type SelectionConfig = z.input<typeof selectionConfigSchema>;
type ParsedConfig = z.output<typeof selectionConfigSchema>;

const baseManifest: AdapterManifest<SelectionConfig> = {
  id: "executor-ecs",
  kind: "executor",
  configSchema: selectionConfigSchema,
  capabilities: {
    maxTimeoutSec: 86400,
    ephemeralDiskGiB: 21,
    network: "private-subnets",
    gracefulCancel: true,
    minBackstopMarginSec: ECS_MIN_BACKSTOP_MARGIN_SEC,
  },
  runtimes: ["node"],
  requires: ["aws-credentials"],
};
export const manifest = baseManifest;

/** The runner role's derived policies: the job role holds them (see `infra`). */
function runnerPolicies(view: DeploymentView): InfraValue[] {
  return view.functions
    .filter((fn) => fn.roles.includes("runner"))
    .flatMap((fn) =>
      fn.policies.flatMap((grant) =>
        grant.policyOutput ? [grant.policyOutput] : [],
      ),
    );
}

/**
 * The runner's static settings in the task definition (ARCHITECTURE.md, "Runner", settings): the
 * runner role's environment bindings (the store table, the bucket, the vault's keys), the region,
 * and `SEIFERT_SOURCES`, each `sources` key's adapter and config for `fetch`. The job values come
 * per run (RunTask overrides) and `SEIFERT_JOB_ROLE_ARN` from the module.
 */
function runnerTaskEnvironment(
  view: DeploymentView,
): Record<string, InfraValue> {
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
      "sources: the runner reads its sources' config from the task definition, so it must be literal (no references)",
    );
  environment.SEIFERT_SOURCES = JSON.stringify(sources);
  return environment;
}

/**
 * HCL module contract (`infra/modules/aws/ecs-runner`): a cluster, the runner's task definition
 * (Fargate, read-only root filesystem, a writable `/tmp` volume on ephemeral storage, an init
 * process, `stopTimeout` 120 s, logs to its own log group), and a security group with HTTPS egress
 * only. Three roles: the execution role (pull the image, write the logs), the task role (the
 * runner's base identity, which may only `sts:AssumeRole` and `sts:TagSession` on the job role),
 * and the job role, which holds the runner role's derived policies (scoped by the session tags)
 * and trusts only the task role with exactly the tags `seifert:job`, `seifert:stack` and
 * `seifert:plan`, none transitive (ARCHITECTURE.md, "Runner writes"). Its ARN reaches the runner
 * as `SEIFERT_JOB_ROLE_ARN` in the task definition.
 *
 * Policies by capability: `run` (the workflow engine: the `step-functions` module attaches it to
 * the state machine's role) is `ecs:RunTask` on the task definition family in this
 * cluster, `ecs:DescribeTasks` and `ecs:StopTask` on the cluster's tasks, `ecs:TagResource` at task
 * creation, and `iam:PassRole` of the task and execution roles to ECS only; `control` (the `steps`
 * role: `find`, `status`, `cancel`) is `ecs:ListTasks` in the cluster and `ecs:DescribeTasks`,
 * `ecs:StopTask` on its tasks.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "ecs-runner",
    outputs: {
      cluster_arn: "string",
      task_definition_family: "string",
      task_definition_arn: "string",
      container_name: "string",
      security_group_id: "string",
      subnet_ids: "string[]",
      task_role_arn: "string",
      job_role_arn: "string",
      execution_role_arn: "string",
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
      cpu: parsed.cpu,
      memory: parsed.memoryMiB,
      architecture: parsed.architecture === "arm64" ? "ARM64" : "X86_64",
      ephemeral_storage_gib: parsed.ephemeralDiskGiB,
      log_retention_days: parsed.logRetentionDays,
      ...(parsed.egressCidrBlocks
        ? { egress_cidr_blocks: [...parsed.egressCidrBlocks] }
        : {}),
      ...(parsed.egressPrefixListIds
        ? { egress_prefix_list_ids: [...parsed.egressPrefixListIds] }
        : {}),
      job_role_policies: runnerPolicies(deployment),
      // The same RunTask the adapter's `start` sends, with the job values as the state machine's
      // JSONata expressions; the module fills in its own ARNs (`states_run_task`).
      states_run_task_template: JSON.stringify(
        toStatesParameters(
          runTaskRequest(
            {
              cluster: STATES_RUN_TASK_TOKENS.cluster,
              taskDefinition: STATES_RUN_TASK_TOKENS.taskDefinition,
              containerName: ECS_CONTAINER_NAME,
              subnets: parsed.subnets,
              securityGroups: [STATES_RUN_TASK_TOKENS.securityGroup],
            },
            STATE_MACHINE_RUN,
          ),
        ),
      ),
      environment: runnerTaskEnvironment(deployment),
    };
  },
  resources: { primary: out("cluster_arn") },
  capabilities: {
    run: { primary: out("policies", "run", "primary") },
    control: { primary: out("policies", "control", "primary") },
  },
  bindings: [
    {
      name: ECS_RUNNER_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("run_task_settings"),
    },
  ],
};

/** An ECS Fargate executor of an AWS deployment, keyed under `executors`. */
export function ecsExecutor(
  config: SelectionConfig,
): AdapterSelection<SelectionConfig> {
  const parsed = selectionConfigSchema.parse(config);
  return {
    manifest: {
      ...baseManifest,
      capabilities: {
        ...baseManifest.capabilities,
        maxTimeoutSec: parsed.maxTimeoutSec,
        ephemeralDiskGiB: parsed.ephemeralDiskGiB,
      },
    },
    infra,
    config: parsed,
    runtimeModule: "@moriyoshi/seifert-executor-ecs",
  };
}
