import {
  type AdapterManifest,
  type AdapterSelection,
  configReference,
  type InfraDescriptor,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** Selection settings: the root directory, a path or a config reference resolved at run time. */
export const selectionConfigSchema = z.strictObject({
  root: configReference(z.string().min(1)),
  /** Largest object accepted, in bytes; 256 MiB by default. */
  maxObjectBytes: z
    .number()
    .int()
    .min(1)
    .max(2 ** 31)
    .optional(),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

/**
 * The standalone platform's blob store: one directory on the host. Every role shares the host, so
 * no requirement row needs an IAM policy, and the runner's `job-read` and `job-write` scope is not
 * enforced (the standalone runner is a local child process). A platform without a writable
 * filesystem and a long-lived process refuses it at validation through `requires`.
 */
export const manifest: AdapterManifest<SelectionConfig> = {
  id: "blob-fs",
  kind: "blob",
  configSchema: selectionConfigSchema,
  capabilities: { versioned: false },
  runtimes: ["node"],
  requires: ["writable-filesystem", "long-lived-process"],
};

/** No Terraform module: the directory lives on the host. */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: { provider: "local", component: "blob-fs", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "local" },
  capabilities: {
    read: { primary: null },
    "job-read": { primary: null },
    "job-write": { primary: null },
  },
  bindings: [],
};

export function fsBlob(
  config: SelectionConfig,
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config: selectionConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-blob-fs",
  };
}
