import type { AwsCredentials } from "@moriyoshi/seifert-aws-signing";
import type { Logger, Orchestrator } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { SfnOrchestrator } from "./orchestrator.js";

const STATE_MACHINE_ARN =
  /^arn:aws(?:-cn|-us-gov)?:states:([a-z0-9-]+):[0-9]{12}:stateMachine:[A-Za-z0-9_-]{1,80}$/;

export const configSchema = z.strictObject({
  /** The state machine's ARN (`SEIFERT_STATE_MACHINE_ARN`); its region is the API's. */
  stateMachineArn: z
    .string()
    .regex(STATE_MACHINE_ARN, "must be a Step Functions state machine ARN"),
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** Defaults to the `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` of `environment`. */
  credentials?: () => AwsCredentials | Promise<AwsCredentials>;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Logger;
}

export {
  infra,
  manifest,
  STATE_MACHINE_BINDING,
  sfnOrchestrator,
} from "./deployment.js";
export { SfnOrchestrator, STOPPED_ERROR } from "./orchestrator.js";
export {
  STATE_MACHINE_RUN,
  type StateMachineExecutor,
  type StateMachineIssue,
  type StateMachineOptions,
  stateMachineDefinition,
  stateMachineIssues,
} from "./state-machine.js";

/** The Step Functions `Orchestrator`: signed JSON requests, no AWS SDK. */
export function create(
  config: Config,
  bindings: Bindings = {},
): SfnOrchestrator & Orchestrator {
  const parsed = configSchema.parse(config);
  const region = STATE_MACHINE_ARN.exec(parsed.stateMachineArn)?.[1] as string;
  const env = bindings.environment ?? {};
  return new SfnOrchestrator({
    region,
    endpoint: (
      parsed.endpoint ?? `https://states.${region}.amazonaws.com`
    ).replace(/\/+$/, ""),
    stateMachineArn: parsed.stateMachineArn,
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
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.sleep ? { sleep: bindings.sleep } : {}),
    ...(bindings.random ? { random: bindings.random } : {}),
    ...(bindings.logger ? { logger: bindings.logger } : {}),
  });
}
