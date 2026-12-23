import type { JsonValue } from "./store.js";
import { RECORD_ID } from "./store.js";

/**
 * The `Orchestrator` port (ARCHITECTURE.md, "Ports" and "The gate in Step Functions"): the job
 * workflow engine as the `api`, `dashboard` and `steps` roles see it. Adapters are
 * `orchestrator-sfn` and `orchestrator-inprocess` (S6b).
 *
 * - **`start`** begins one workflow per job. It is idempotent on the job ID (Step Functions:
 *   the execution name is the job ID), so a retried submission never runs a job twice; starting a
 *   job whose workflow already exists returns the existing handle.
 * - **`resume`** completes a waiting gate (S7: an approval stage; Step Functions:
 *   `SendTaskSuccess` with the task token the gate's step handler stored). A token is used at
 *   most once: a second resume with the same token is `conflict`, an unknown one `not-found`.
 * - **`stop`** ends the workflow of a job (cancellation). The workflow's own cleanup (stopping the
 *   executor, releasing the lease, recording `CANCELLED`) is the engine's job, not the caller's;
 *   stopping a finished or unknown workflow does nothing.
 */
export interface Orchestrator {
  start(job: { jobId: string }): Promise<WorkflowHandle>;
  resume(gate: GateResumption): Promise<void>;
  stop(job: { jobId: string }, reason: string): Promise<void>;
}

export interface WorkflowHandle {
  jobId: string;
  /** The engine's identifier (a Step Functions execution ARN). */
  id: string;
}

export interface GateResumption {
  jobId: string;
  /** The token the gate's step handler stored when the gate began waiting. */
  token: string;
  /** What the gate decided (TODO(S7): the evaluator's result). */
  outcome: JsonValue;
}

export type OrchestratorErrorCode =
  | "invalid"
  | "not-found"
  | "conflict"
  | "unavailable";

export class OrchestratorError extends Error {
  override name = "OrchestratorError";
  constructor(
    readonly code: OrchestratorErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function checkWorkflowJobId(jobId: string): string {
  if (typeof jobId !== "string" || !RECORD_ID.test(jobId) || jobId.length > 80)
    throw new OrchestratorError(
      "invalid",
      "jobId must be a record id of at most 80 characters (a Step Functions execution name)",
    );
  return jobId;
}
