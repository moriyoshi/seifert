import {
  type AdapterManifest,
  type AdapterSelection,
  deploymentValue,
  type InfraDescriptor,
  out,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** The environment binding that carries the table name to every role that holds a store row. */
export const STORE_TABLE_BINDING = "SEIFERT_STORE_TABLE";

/** Selection settings: request bounds and an endpoint override for emulators. */
export const selectionConfigSchema = z.strictObject({
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: "store-dynamodb",
  kind: "store",
  configSchema: selectionConfigSchema,
  // Every write is a TransactWriteItems with per-item conditions.
  capabilities: { conditionalWrites: true },
  runtimes: ["node"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/dynamodb`): the single table with the `ttlEpoch` TTL attribute,
 * and one policy per capability the requirement rows name. `read` and `write` cover the table;
 * `job-write` is the runner's, confined by `dynamodb:LeadingKeys` to its own job's keys through
 * the `seifert:job` session tag (`JOB#<tag>` read, `RUN#<tag>` read and write).
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "dynamodb",
    outputs: {
      table_name: "string",
      table_arn: "string",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: () => ({
    name: deploymentValue("name"),
    protection: deploymentValue("protection"),
    tags: deploymentValue("tags"),
  }),
  resources: { primary: out("table_arn") },
  capabilities: {
    read: { primary: out("policies", "read", "primary") },
    write: { primary: out("policies", "write", "primary") },
    "job-write": { primary: out("policies", "job-write", "primary") },
  },
  bindings: [
    {
      name: STORE_TABLE_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("table_name"),
    },
  ],
};

/** The store selection of an AWS deployment: the table the deployment creates. */
export function dynamoStore(
  config: SelectionConfig = {},
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config: selectionConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-store-dynamodb",
  };
}
