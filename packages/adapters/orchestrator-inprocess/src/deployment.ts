import type {
  AdapterManifest,
  AdapterSelection,
  InfraDescriptor,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

export const selectionConfigSchema = z.strictObject({
  /** Between WaitForLease attempts. */
  leasePollMs: z.number().int().min(10).max(300_000).default(5000),
  /** Between checks of a running executor. */
  runPollMs: z.number().int().min(10).max(300_000).default(5000),
  /** Between Finalize's checks of a stopping executor. */
  stopWaitMs: z.number().int().min(10).max(300_000).default(15_000),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

/**
 * The standalone platform's orchestrator: the job workflow runs inside the process that serves
 * the API, so it needs a long-lived process whose state the API shares (`start` hands the job to
 * an engine in the same process). Nothing it does needs cloud access.
 */
export const manifest: AdapterManifest<SelectionConfig> = {
  id: "orchestrator-inprocess",
  kind: "orchestrator",
  configSchema: selectionConfigSchema,
  capabilities: {},
  runtimes: ["node"],
  requires: ["long-lived-process", "shared-process-state"],
  accessFreeCapabilities: ["start", "signal", "stop"],
};

/** No Terraform module: the engine is part of the process. */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "local",
    component: "orchestrator-inprocess",
    outputs: {},
  },
  inputs: () => ({}),
  resources: { primary: "in-process" },
  capabilities: {
    start: { primary: null },
    signal: { primary: null },
    stop: { primary: null },
  },
  bindings: [],
};

/** The orchestrator selection of a standalone deployment. */
export function inProcessOrchestrator(
  config: SelectionConfig = {},
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    runtimeModule: "@moriyoshi/seifert-orchestrator-inprocess",
    config: selectionConfigSchema.parse(config),
  };
}
