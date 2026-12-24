import {
  type AdapterManifest,
  type AdapterSelection,
  configReference,
  type InfraDescriptor,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** Selection settings: the database file, a path or a config reference resolved at run time. */
export const selectionConfigSchema = z.strictObject({
  path: configReference(z.string().min(1)),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

/**
 * The standalone platform's store: one SQLite file in one long-lived Node process. Lease
 * acquisition and status transitions are `BEGIN IMMEDIATE` transactions, so
 * `conditionalWrites` holds. Every role shares the process, so no requirement row needs an IAM
 * policy and the runner's `job-write` scope is the process boundary (the standalone runner is a
 * local child process of the standalone server, `executor-local`). A platform without a writable filesystem and a long-lived,
 * shared process refuses it at validation through `requires`.
 */
export const manifest: AdapterManifest<SelectionConfig> = {
  id: "store-sqlite",
  kind: "store",
  configSchema: selectionConfigSchema,
  capabilities: { conditionalWrites: true },
  runtimes: ["node"],
  requires: [
    "writable-filesystem",
    "long-lived-process",
    "shared-process-state",
  ],
};

/** No Terraform module: the file lives on the host. */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: { provider: "local", component: "store-sqlite", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "local" },
  capabilities: {
    read: { primary: null },
    write: { primary: null },
    "job-write": { primary: null },
  },
  bindings: [],
};

export function sqliteStore(
  config: SelectionConfig,
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/seifert-store-sqlite",
  };
}
