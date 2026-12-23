import { RUNNER_JOB_ID_ENV } from "@moriyoshi/seifert-core";

/**
 * Where and how runner tasks run: the `ecs-runner` module's outputs (cluster, task definition,
 * security group) and the deployment's private subnets.
 */
export interface EcsRunnerSettings {
  cluster: string;
  /** The task definition family (the latest active revision) or a `family:revision` / ARN. */
  taskDefinition: string;
  /** The runner's container in the task definition (`runner` in the module). */
  containerName: string;
  subnets: readonly string[];
  securityGroups: readonly string[];
  /** Fargate platform version; `LATEST` by default. */
  platformVersion?: string;
}

/** The job-specific values of a RunTask request; plain strings, or expressions of a workflow. */
export interface EcsRunTaskJob {
  jobId: string;
  stack: string;
  planId?: string;
}

/** `RunTask` as the ECS JSON API spells it (camelCase). */
export interface EcsRunTaskRequest {
  cluster: string;
  taskDefinition: string;
  launchType: "FARGATE";
  platformVersion: string;
  count: 1;
  startedBy: string;
  clientToken: string;
  enableExecuteCommand: false;
  networkConfiguration: {
    awsvpcConfiguration: {
      subnets: string[];
      securityGroups: string[];
      assignPublicIp: "DISABLED";
    };
  };
  overrides: {
    containerOverrides: {
      name: string;
      environment: { name: string; value: string }[];
    }[];
  };
  tags: { key: string; value: string }[];
}

/** `startedBy` on every runner task, so an operator can list them (`ListTasks --started-by`). */
export const RUNNER_STARTED_BY = "seifert-runner";

/**
 * The one `RunTask` request for a job, shared by the adapter's `start` and the Step Functions
 * state machine (`ecs:runTask.sync`, S6b) through {@link toStatesParameters}, so both start the
 * runner identically:
 *
 * - Fargate in the private subnets with no public IP, one task;
 * - the job ID as `SEIFERT_JOB_ID` in the runner container's environment and nothing else (the
 *   runner loads its job from the store; overrides are visible to `ecs:DescribeTasks`);
 * - `clientToken` = the job ID, so a retried start (12 hours, ECS's idempotency window) returns the
 *   same task instead of a second one;
 * - task tags `seifert:job`, `seifert:stack` and (when the job has a plan) `seifert:plan`, so
 *   `status` can check a task belongs to the job it is asked about, and operators can find it.
 *   They are task resource tags, not IAM session tags (see ARCHITECTURE.md, "Runner writes").
 *
 * Job values are not validated here, so a workflow can pass expressions (JSONata `{% ... %}`);
 * `start` checks them before calling it.
 */
export function runTaskRequest(
  settings: EcsRunnerSettings,
  job: EcsRunTaskJob,
): EcsRunTaskRequest {
  return {
    cluster: settings.cluster,
    taskDefinition: settings.taskDefinition,
    launchType: "FARGATE",
    platformVersion: settings.platformVersion ?? "LATEST",
    count: 1,
    startedBy: RUNNER_STARTED_BY,
    clientToken: job.jobId,
    enableExecuteCommand: false,
    networkConfiguration: {
      awsvpcConfiguration: {
        subnets: [...settings.subnets],
        securityGroups: [...settings.securityGroups],
        assignPublicIp: "DISABLED",
      },
    },
    overrides: {
      containerOverrides: [
        {
          name: settings.containerName,
          environment: [{ name: RUNNER_JOB_ID_ENV, value: job.jobId }],
        },
      ],
    },
    tags: [
      { key: "seifert:job", value: job.jobId },
      { key: "seifert:stack", value: job.stack },
      ...(job.planId === undefined
        ? []
        : [{ key: "seifert:plan", value: job.planId }]),
    ],
  };
}

type Pascal<T> = T extends readonly (infer U)[]
  ? Pascal<U>[]
  : T extends object
    ? { [K in keyof T as K extends string ? Capitalize<K> : K]: Pascal<T[K]> }
    : T;

/**
 * The same request as Step Functions' ECS integration takes it: every key capitalized
 * (`Cluster`, `NetworkConfiguration.AwsvpcConfiguration.Subnets`, `Overrides.ContainerOverrides`),
 * values unchanged.
 */
export function toStatesParameters(
  request: EcsRunTaskRequest,
): Pascal<EcsRunTaskRequest> {
  const convert = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(convert)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
              `${key[0]?.toUpperCase() ?? ""}${key.slice(1)}`,
              convert(item),
            ]),
          )
        : value;
  return convert(request) as Pascal<EcsRunTaskRequest>;
}
