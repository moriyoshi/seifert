import type {
  Clock,
  Logger,
  Orchestrator,
  WorkflowSteps,
} from "@moriyoshi/seifert-core";
import { systemClock } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { InProcessOrchestrator } from "./engine.js";

export const configSchema = z.strictObject({
  leasePollMs: z.number().int().min(1).max(300_000).optional(),
  runPollMs: z.number().int().min(1).max(300_000).optional(),
  stopWaitMs: z.number().int().min(1).max(300_000).optional(),
  finalizeAttempts: z.number().int().min(1).max(100).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** The step handlers (`JobWorkflow` from `core`, built by the platform over its ports). */
  steps: WorkflowSteps;
  clock?: Clock;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  logger?: Pick<Logger, "warn" | "error">;
}

export {
  infra,
  inProcessOrchestrator,
  manifest,
} from "./deployment.js";
export { InProcessOrchestrator, STOPPED_ERROR } from "./engine.js";

/** The in-process `Orchestrator`. TODO(S6c): the standalone platform builds `steps` from its ports. */
export function create(
  config: Config,
  bindings: Bindings,
): InProcessOrchestrator & Orchestrator {
  const parsed = configSchema.parse(config);
  return new InProcessOrchestrator({
    steps: bindings.steps,
    clock: bindings.clock ?? systemClock,
    ...(bindings.sleep ? { sleep: bindings.sleep } : {}),
    ...(bindings.logger ? { logger: bindings.logger } : {}),
    ...parsed,
  });
}
