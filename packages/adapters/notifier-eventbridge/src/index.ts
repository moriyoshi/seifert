import type { AwsCredentials } from "@moriyoshi/seifert-aws-signing";
import type { Logger, Notifier } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { selectionConfigSchema } from "./deployment.js";
import { EventBridgeNotifier } from "./notifier.js";

const BUS_ARN =
  /^arn:aws(?:-cn|-us-gov)?:events:([a-z0-9-]+):[0-9]{12}:event-bus\/[A-Za-z0-9._-]{1,256}$/;

export const configSchema = selectionConfigSchema
  .omit({ busName: true })
  .extend({
    /** The bus's ARN (`SEIFERT_NOTIFIER_EVENT_BUS`); its region is the requests'. */
    busArn: z.string().regex(BUS_ARN, "must be an EventBridge event bus ARN"),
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
  EVENT_BUS_BINDING,
  eventBridgeNotifier,
  infra,
  manifest,
} from "./deployment.js";
export { EventBridgeNotifier } from "./notifier.js";

/** The EventBridge `Notifier`: signed JSON requests, no AWS SDK. */
export function create(config: Config, bindings: Bindings = {}): Notifier {
  const parsed = configSchema.parse(config);
  const region = BUS_ARN.exec(parsed.busArn)?.[1] as string;
  const env = bindings.environment ?? {};
  return new EventBridgeNotifier({
    region,
    endpoint: (
      parsed.endpoint ?? `https://events.${region}.amazonaws.com`
    ).replace(/\/+$/, ""),
    bus: parsed.busArn,
    source: parsed.source ?? "seifert",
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
