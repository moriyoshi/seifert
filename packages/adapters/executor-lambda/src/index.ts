import type { AwsCredentials } from "@moriyoshi/seifert-aws-signing";
import {
  type Clock,
  type Executor,
  type Logger,
  type Store,
  systemClock,
} from "@moriyoshi/seifert-core";
import { z } from "zod";
import {
  LAMBDA_EXIT_GRACE_SEC,
  LAMBDA_MAX_FUNCTION_TIMEOUT_SEC,
  LAMBDA_MAX_TIMEOUT_SEC,
} from "./deployment.js";
import { LambdaExecutor } from "./executor.js";

const FUNCTION_ARN =
  /^arn:aws(?:-cn|-us-gov)?:lambda:([a-z0-9-]+):[0-9]{12}:function:[A-Za-z0-9_-]{1,64}$/;

export const configSchema = z
  .strictObject({
    /** The runner function's ARN (its region is the API's). */
    functionName: z
      .string()
      .regex(FUNCTION_ARN, "must be a Lambda function ARN"),
    maxTimeoutSec: z
      .number()
      .int()
      .min(60)
      .max(LAMBDA_MAX_TIMEOUT_SEC)
      .default(LAMBDA_MAX_TIMEOUT_SEC),
    /** The function's timeout; `maxTimeoutSec` plus the exit grace by default. */
    functionTimeoutSec: z
      .number()
      .int()
      .min(1)
      .max(LAMBDA_MAX_FUNCTION_TIMEOUT_SEC)
      .optional(),
    endpoint: z.url().optional(),
    requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
    overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
  })
  .superRefine((config, ctx) => {
    if (
      config.functionTimeoutSec !== undefined &&
      config.functionTimeoutSec < config.maxTimeoutSec
    )
      ctx.addIssue({
        code: "custom",
        path: ["functionTimeoutSec"],
        message: "must cover maxTimeoutSec",
      });
  });
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** The runner's records: the executor's only view of its runs (required). */
  store: Pick<Store, "readRunnerRecords" | "requestRunnerStop">;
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
  infra,
  LAMBDA_EXIT_GRACE_SEC,
  LAMBDA_MAX_TIMEOUT_SEC,
  LAMBDA_MIN_BACKSTOP_MARGIN_SEC,
  LAMBDA_RUNNER_BINDING,
  lambdaExecutor,
  manifest,
} from "./deployment.js";
export { EXECUTOR_ID, LambdaExecutor, START_WINDOW_MS } from "./executor.js";
export {
  invokePayload,
  type LambdaInvokeJob,
  type LambdaRunnerSettings,
  statesInvokeArguments,
} from "./invoke.js";

/** The Lambda `Executor` (the aws platform builds its config from `SEIFERT_EXECUTORS`). */
export function create(config: Config, bindings: Bindings): Executor {
  const parsed = configSchema.parse(config);
  if (!bindings?.store)
    throw new Error(
      "executor-lambda needs the store binding (the runner's records)",
    );
  const region = FUNCTION_ARN.exec(parsed.functionName)?.[1] as string;
  const env = bindings.environment ?? {};
  return new LambdaExecutor({
    region,
    endpoint: (
      parsed.endpoint ?? `https://lambda.${region}.amazonaws.com`
    ).replace(/\/+$/, ""),
    functionName: parsed.functionName,
    maxTimeoutSec: parsed.maxTimeoutSec,
    functionTimeoutSec:
      parsed.functionTimeoutSec ??
      Math.min(
        LAMBDA_MAX_FUNCTION_TIMEOUT_SEC,
        parsed.maxTimeoutSec + LAMBDA_EXIT_GRACE_SEC,
      ),
    store: bindings.store,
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
