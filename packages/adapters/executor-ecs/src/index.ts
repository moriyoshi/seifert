import type { AwsCredentials } from "@moriyoshi/seifert-aws-signing";
import {
  type Clock,
  type Executor,
  type Logger,
  systemClock,
} from "@moriyoshi/seifert-core";
import { z } from "zod";
import { EcsExecutor } from "./executor.js";

const CLUSTER_ARN =
  /^arn:aws(?:-cn|-us-gov)?:ecs:([a-z0-9-]+):[0-9]{12}:cluster\/[A-Za-z0-9_-]{1,255}$/;

export const configSchema = z.strictObject({
  /** The cluster ARN (its region is the API's). */
  cluster: z.string().regex(CLUSTER_ARN, "must be an ECS cluster ARN"),
  taskDefinition: z.string().min(1).max(1600),
  containerName: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,255}$/)
    .default("runner"),
  subnets: z
    .array(z.string().regex(/^subnet-[0-9a-f]{8,17}$/))
    .min(1)
    .max(16),
  securityGroups: z
    .array(z.string().regex(/^sg-[0-9a-f]{8,17}$/))
    .min(1)
    .max(5),
  platformVersion: z
    .string()
    .regex(/^(?:LATEST|\d+\.\d+\.\d+)$/)
    .optional(),
  maxTimeoutSec: z
    .number()
    .int()
    .min(60)
    .max(7 * 86400)
    .default(86400),
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** Defaults to the `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` of `environment`. */
  credentials?: () => AwsCredentials | Promise<AwsCredentials>;
  environment?: Readonly<Record<string, string | undefined>>;
  clock?: Clock;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Logger;
}

export {
  ECS_RUNNER_BINDING,
  ECS_STOP_TIMEOUT_SEC,
  ecsExecutor,
  infra,
  manifest,
} from "./deployment.js";
export { EcsExecutor, EXECUTOR_ID } from "./executor.js";
export {
  type EcsRunnerSettings,
  type EcsRunTaskJob,
  type EcsRunTaskRequest,
  RUNNER_STARTED_BY,
  runTaskRequest,
  toStatesParameters,
} from "./run-task.js";

/** The ECS Fargate `Executor` (the aws platform builds its config from `SEIFERT_EXECUTORS`). */
export function create(config: Config, bindings: Bindings = {}): Executor {
  const parsed = configSchema.parse(config);
  const region = CLUSTER_ARN.exec(parsed.cluster)?.[1] as string;
  const env = bindings.environment ?? {};
  return new EcsExecutor({
    region,
    endpoint: (
      parsed.endpoint ?? `https://ecs.${region}.amazonaws.com`
    ).replace(/\/+$/, ""),
    cluster: parsed.cluster,
    taskDefinition: parsed.taskDefinition,
    containerName: parsed.containerName,
    subnets: parsed.subnets,
    securityGroups: parsed.securityGroups,
    ...(parsed.platformVersion
      ? { platformVersion: parsed.platformVersion }
      : {}),
    maxTimeoutSec: parsed.maxTimeoutSec,
    credentials:
      bindings.credentials ??
      (() => ({
        accessKeyId: env.AWS_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? "",
        sessionToken: env.AWS_SESSION_TOKEN,
      })),
    ...(parsed.requestTimeoutMs
      ? { requestTimeoutMs: parsed.requestTimeoutMs }
      : {}),
    ...(parsed.overallTimeoutMs
      ? { overallTimeoutMs: parsed.overallTimeoutMs }
      : {}),
    clock: bindings.clock ?? systemClock,
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.sleep ? { sleep: bindings.sleep } : {}),
    ...(bindings.random ? { random: bindings.random } : {}),
    ...(bindings.logger ? { logger: bindings.logger } : {}),
  });
}
