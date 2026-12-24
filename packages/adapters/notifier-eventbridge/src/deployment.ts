import {
  type AdapterManifest,
  type AdapterSelection,
  deploymentValue,
  type InfraDescriptor,
  out,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** The environment binding that carries the event bus's ARN to the roles that publish. */
export const EVENT_BUS_BINDING = "SEIFERT_NOTIFIER_EVENT_BUS";

export const selectionConfigSchema = z.strictObject({
  /**
   * An existing bus's name (`default` for the account's default bus); by default the module
   * creates `<deployment>-events`.
   */
  busName: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,256}$/)
    .optional(),
  /** The events' `Source` (`seifert` by default). */
  source: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,256}$/)
    .optional(),
  /** Emulator or VPC endpoint override: an origin. */
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: "notifier-eventbridge",
  kind: "notifier",
  configSchema: selectionConfigSchema,
  capabilities: { delivery: "at-least-once", dedupe: "consumer-by-id" },
  runtimes: ["node"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/eventbridge-notifier`): the event bus (created as
 * `<deployment>-events` unless `busName` names an existing one) and the `publish` policy:
 * `events:PutEvents` on that bus only, with `events:source` equal to the configured source. The
 * publishing roles get the bus ARN as `SEIFERT_NOTIFIER_EVENT_BUS`. Rules and targets are the
 * operator's: Seifert only publishes.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "eventbridge-notifier",
    outputs: {
      bus_arn: "string",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => {
    const parsed = selectionConfigSchema.parse(config);
    return {
      name: deploymentValue("name"),
      tags: deploymentValue("tags"),
      ...(parsed.busName === undefined ? {} : { bus_name: parsed.busName }),
      event_source: parsed.source ?? "seifert",
    };
  },
  resources: { primary: out("bus_arn") },
  capabilities: {
    publish: { primary: out("policies", "publish", "primary") },
  },
  bindings: [
    {
      name: EVENT_BUS_BINDING,
      kind: "env",
      purpose: "primary",
      capabilities: ["publish"],
      value: out("bus_arn"),
    },
  ],
};

/** The notifier selection of an AWS deployment: approval and job events on an EventBridge bus. */
export function eventBridgeNotifier(
  config: SelectionConfig = {},
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config: selectionConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-notifier-eventbridge",
  };
}
