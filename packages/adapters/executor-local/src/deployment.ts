import type {
  AdapterManifest,
  AdapterSelection,
  InfraDescriptor,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/**
 * Selection settings of the standalone platform's executor: how to start the runner as a child
 * process of the standalone server (`process`, the default: `node <runner bundle>`), or in the
 * runner image through the docker CLI (`docker`: `docker run` of the image with a read-only root
 * and a tmpfs `/tmp`; it needs a docker daemon). The standalone platform adds the runner's static
 * settings (its store, blob directory and vault key, the sources) when it composes the executor.
 */
export const selectionConfigSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("process"),
    /** The Node binary; the standalone process's own by default. */
    node: z.string().startsWith("/").optional(),
    /** The runner bundle (`seifert build`'s `runner-image/runner.mjs`, or the runner's `bundle`). */
    runner: z.string().startsWith("/"),
    /** The terraform binary and the provider mirror the runner uses. */
    terraform: z.string().startsWith("/"),
    providerMirror: z.string().startsWith("/"),
    maxTimeoutSec: z.number().int().min(60).max(86400).default(3600),
  }),
  z.strictObject({
    mode: z.literal("docker"),
    docker: z.string().startsWith("/").default("/usr/bin/docker"),
    /** The runner image, pinned by digest or a local tag (`seifert-runner:dev`). */
    image: z.string().min(1).max(1024),
    maxTimeoutSec: z.number().int().min(60).max(86400).default(3600),
  }),
]);
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: "executor-local",
  kind: "executor",
  configSchema: selectionConfigSchema,
  capabilities: {
    maxTimeoutSec: 86400,
    ephemeralDiskGiB: 1,
    network: "host",
    gracefulCancel: true,
  },
  runtimes: ["node"],
  // Runs are children of the standalone process, tracked in its memory.
  requires: ["long-lived-process", "shared-process-state"],
};

/** No Terraform module: runs are local processes. */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: { provider: "local", component: "executor-local", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "local" },
  capabilities: { run: { primary: null }, control: { primary: null } },
  bindings: [],
};

export function localExecutor(
  config: SelectionConfig,
): AdapterSelection<SelectionConfig> {
  const parsed = selectionConfigSchema.parse(config);
  return {
    manifest: {
      ...manifest,
      capabilities: {
        ...manifest.capabilities,
        maxTimeoutSec: parsed.maxTimeoutSec,
      },
    },
    infra,
    config: parsed,
    runtimeModule: "@moriyoshi/seifert-executor-local",
  };
}
