import {
  type AdapterManifest,
  type AdapterSelection,
  type DeploymentView,
  deploymentValue,
  type InfraDescriptor,
  type InfraValue,
  out,
  output,
} from "@moriyoshi/seifert-core";
import { z } from "zod";
import {
  EXECUTOR_RESOURCES,
  type StateMachineExecutor,
  stateMachineDefinition,
  stateMachineIssues,
} from "./state-machine.js";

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
  /** Days the state machine's (error-level, no execution data) logs are kept. */
  logRetentionDays: z.number().int().min(1).max(3653).default(30),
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

/** The executors the state machine runs: the deployment's executor selections (`executor-<key>`). */
function stateMachineExecutors(
  view: DeploymentView,
): Record<string, StateMachineExecutor & { path: string }> {
  return Object.fromEntries(
    (view.selections ?? [])
      .filter((selection) => selection.kind === "executor")
      .map((selection) => [
        selection.path.slice("executor-".length),
        {
          path: selection.path,
          id: selection.id,
          // The executor's module renders its integration's arguments (`executor-ecs`'s
          // `toStatesParameters`, `executor-lambda`'s `statesInvokeArguments`); the definition
          // embeds that output as it is.
          runTask: output(
            selection.path,
            "states_run_task",
          ) as unknown as Record<string, unknown>,
        },
      ]),
  );
}

/**
 * HCL module contract (`infra/modules/aws/step-functions`): a Standard state machine named
 * `<deployment>-jobs` whose definition is `stateMachineDefinition` (the `steps` function by name,
 * `<deployment>-<function id>`, so the state machine does not depend on the function platform's
 * module, which takes the state machine's ARN; the executors' `states_run_task`), its log group
 * (errors only, no execution data: states carry job IDs, never secrets, but the inputs are not
 * needed), and its execution role. Policies by capability: `start` (`states:StartExecution` on
 * the state machine), `signal` (`states:SendTaskSuccess`, `states:SendTaskFailure`; task tokens
 * carry no resource, so `*`), `stop` (`states:StopExecution` on its executions).
 *
 * The execution role is the module's own, not a requirement row (rows grant function roles):
 * `lambda:InvokeFunction` on the `steps` function; for `ecs:runTask.sync` (documented at
 * https://docs.aws.amazon.com/step-functions/latest/dg/connect-ecs.html) the executors' `run`
 * policies (`ecs:RunTask` on the runner's task definition family, `iam:PassRole` of its task and
 * execution roles to ECS), `ecs:StopTask` and `ecs:DescribeTasks` (`*`, the task ID is not known in
 * advance), and `events:PutTargets`, `events:PutRule`, `events:DescribeRule` on
 * `rule/StepFunctionsGetEventsForECSTaskRule`; for `lambda:invoke` the Lambda executor's `run`
 * policy (`lambda:InvokeFunction` on the runner function). Executors the state machine cannot run
 * (`stateMachineIssues`: CodeBuild) leave the definition out; the platform refuses them at
 * `executors.<key>`.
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
  inputs: (config, view) => {
    const parsed = selectionConfigSchema.parse(config);
    const executors = stateMachineExecutors(view);
    const steps = view.functions.find((fn) => fn.roles.includes("steps"));
    const inputs: Record<string, InfraValue> = {
      name: deploymentValue("name"),
      tags: deploymentValue("tags"),
      log_retention_days: parsed.logRetentionDays,
      run_policies: Object.values(executors)
        .filter((executor) => Object.hasOwn(EXECUTOR_RESOURCES, executor.id))
        .map((executor) => output(executor.path, "policies", "run", "primary")),
    };
    if (steps && view.name && stateMachineIssues(executors).length === 0) {
      const stepsFunctionName = `${view.name}-${steps.id}`;
      inputs.steps_function_name = stepsFunctionName;
      inputs.definition = stateMachineDefinition({
        stepsFunctionArn: stepsFunctionName,
        executors,
        leasePollSeconds: parsed.leasePollSeconds,
        stopWaitSeconds: parsed.stopWaitSeconds,
        watchSeconds: parsed.watchSeconds,
      }) as unknown as InfraValue;
    }
    return inputs;
  },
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
