import {
  type AdapterManifest,
  type AdapterSelection,
  deploymentValue,
  type InfraDescriptor,
  out,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** The environment binding that carries the state machine's ARN to `api` and `dashboard`. */
export const STATE_MACHINE_BINDING = "SEIFERT_STATE_MACHINE_ARN";

export const selectionConfigSchema = z.strictObject({
  region: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .optional(),
  endpoint: z.url().optional(),
  /** Between WaitForLease attempts (the state machine's Wait state). */
  leasePollSeconds: z.number().int().min(1).max(3600).default(15),
  /** Between Finalize's checks of a stopping executor. */
  stopWaitSeconds: z.number().int().min(1).max(3600).default(15),
  /** Between checks for a cancellation request while the executor runs. */
  watchSeconds: z.number().int().min(5).max(3600).default(30),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: "orchestrator-sfn",
  kind: "orchestrator",
  configSchema: selectionConfigSchema,
  capabilities: {},
  runtimes: ["node"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/step-functions`, TODO(S6c)): a Standard state machine
 * whose definition is `stateMachineDefinition` (the `steps` function's ARN and the executors'
 * `runTask` arguments, `executor-ecs`'s `run_task_settings`), its log group, and its execution
 * role. Policies by capability: `start` (`states:StartExecution` on the state machine), `signal`
 * (`states:SendTaskSuccess`, `states:SendTaskFailure`; task tokens carry no resource, so `*`),
 * `stop` (`states:StopExecution` on its executions).
 *
 * The execution role is the module's own, not a requirement row (rows grant function roles):
 * `lambda:InvokeFunction` on the `steps` function; for `ecs:runTask.sync` (documented at
 * https://docs.aws.amazon.com/step-functions/latest/dg/connect-ecs.html) `ecs:RunTask` on the
 * runner's task definition family, `ecs:StopTask` and `ecs:DescribeTasks` (`*`, the task ID is
 * not known in advance), `events:PutTargets`, `events:PutRule`, `events:DescribeRule` on
 * `rule/StepFunctionsGetEventsForECSTaskRule`, and `iam:PassRole` of the runner's task and
 * execution roles to `ecs-tasks.amazonaws.com`. TODO(S6c): the module and its wiring.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "step-functions",
    outputs: {
      state_machine_arn: "string",
      role_arn: "string",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: () => ({
    name: deploymentValue("name"),
    tags: deploymentValue("tags"),
    // TODO(S6c): `definition` from `stateMachineDefinition` with the `steps` function's ARN and
    // the executors' `run_task_settings`, and the execution role's policies.
  }),
  resources: { primary: out("state_machine_arn") },
  capabilities: {
    start: { primary: out("policies", "start", "primary") },
    signal: { primary: out("policies", "signal", "primary") },
    stop: { primary: out("policies", "stop", "primary") },
  },
  bindings: [
    {
      name: STATE_MACHINE_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("state_machine_arn"),
    },
  ],
};

/** The orchestrator selection of an AWS deployment. */
export function sfnOrchestrator(
  config: SelectionConfig = {},
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    runtimeModule: "@moriyoshi/seifert-orchestrator-sfn",
    config: selectionConfigSchema.parse(config),
  };
}
