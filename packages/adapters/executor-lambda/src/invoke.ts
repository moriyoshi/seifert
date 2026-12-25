import {
  executorRunId,
  type JobPhase,
  NO_PLAN_ID,
} from "@moriyoshi/seifert-core";

/** Where runner invocations go: the `lambda-runner` module's function. */
export interface LambdaRunnerSettings {
  /** The runner function's name (or ARN). */
  functionName: string;
}

/** The job-specific values of an invocation; plain strings, or expressions of a workflow. */
export interface LambdaInvokeJob {
  jobId: string;
  stack: string;
  planId?: string;
  phase: JobPhase | (string & {});
  /** The run's token; `executorRunId` (`<jobId>.<phase>`) by default. */
  runId?: string;
}

/**
 * The runner's invocation payload (`runnerInvocationSchema` in core): the job ID, stack and plan
 * (`-` for none), the phase and the run's token, nothing else and nothing secret. Shared by the
 * adapter's `start` and the state machine (`lambda:invoke`, {@link statesInvokeArguments}), so
 * both start the runner identically. Job values are not validated here, so a workflow can pass
 * JSONata expressions; `start` checks them first.
 */
export function invokePayload(job: LambdaInvokeJob): {
  jobId: string;
  stack: string;
  planId: string;
  phase: string;
  runId: string;
} {
  return {
    jobId: job.jobId,
    stack: job.stack,
    planId: job.planId ?? NO_PLAN_ID,
    phase: job.phase,
    runId:
      job.runId ??
      executorRunId({ jobId: job.jobId, phase: job.phase as JobPhase }),
  };
}

/**
 * The state machine's `lambda:invoke` arguments: a synchronous (`RequestResponse`) invocation of
 * the runner function with {@link invokePayload}. Synchronous, not `Event`: the Task state then
 * ends when the invocation ends (Lambda has no API to ask about an asynchronous invocation), its
 * `TimeoutSeconds` is the workflow's backstop, and Lambda does not retry it.
 */
export function statesInvokeArguments(
  settings: LambdaRunnerSettings,
  job: LambdaInvokeJob,
): {
  FunctionName: string;
  InvocationType: "RequestResponse";
  Payload: ReturnType<typeof invokePayload>;
} {
  return {
    FunctionName: settings.functionName,
    InvocationType: "RequestResponse",
    Payload: invokePayload(job),
  };
}
