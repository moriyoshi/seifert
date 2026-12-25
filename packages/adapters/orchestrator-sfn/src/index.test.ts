import { OrchestratorError, validateDeployment } from "@moriyoshi/seifert-core";
import {
  exampleDeployment,
  runOrchestratorContract,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import {
  create,
  STATE_MACHINE_RUN,
  sfnOrchestrator,
  stateMachineDefinition,
  stateMachineIssues,
} from "./index.js";
import { fakeSfn } from "./test-support/fake-sfn.js";

const STATE_MACHINE =
  "arn:aws:states:ap-northeast-1:111111111111:stateMachine:seifert-jobs";
const STEPS =
  "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-steps";
const credentials = () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
});

function world() {
  const sfn = fakeSfn(STATE_MACHINE);
  const orchestrator = create(
    { stateMachineArn: STATE_MACHINE },
    { fetch: sfn.fetch, credentials },
  );
  return { sfn, orchestrator };
}

runOrchestratorContract("orchestrator-sfn", () => {
  const { sfn, orchestrator } = world();
  return {
    orchestrator,
    openGate: async (jobId) => sfn.openTask(orchestrator.executionArn(jobId)),
    inspect: async (jobId) => {
      const execution = sfn.executions.get(orchestrator.executionArn(jobId));
      return execution
        ? {
            state: execution.status === "RUNNING" ? "running" : "stopped",
            outcomes: execution.outputs as never,
            starts: execution.starts,
          }
        : { state: "absent", outcomes: [], starts: 0 };
    },
  };
});

/**
 * `executor-ecs`'s `toStatesParameters(runTaskRequest(settings, STATE_MACHINE_RUN))` for one
 * cluster, written out (an adapter may not import another: the descriptor embeds the
 * `ecs-runner` module's `states_run_task` output, which `executor-ecs` renders).
 */
const RUN_TASK = {
  Cluster: "arn:aws:ecs:ap-northeast-1:111111111111:cluster/seifert-runner",
  TaskDefinition: "seifert-runner",
  LaunchType: "FARGATE",
  PlatformVersion: "LATEST",
  Count: 1,
  StartedBy: "seifert-runner",
  ClientToken: STATE_MACHINE_RUN.runId,
  EnableExecuteCommand: false,
  NetworkConfiguration: {
    AwsvpcConfiguration: {
      Subnets: ["subnet-0123456789abcdef0"],
      SecurityGroups: ["sg-0123456789abcdef0"],
      AssignPublicIp: "DISABLED",
    },
  },
  Overrides: {
    ContainerOverrides: [
      {
        Name: "runner",
        Environment: [
          { Name: "SEIFERT_JOB_ID", Value: STATE_MACHINE_RUN.jobId },
          { Name: "SEIFERT_STACK", Value: STATE_MACHINE_RUN.stack },
          { Name: "SEIFERT_PLAN_ID", Value: STATE_MACHINE_RUN.planId },
        ],
      },
    ],
  },
  Tags: [
    { Key: "seifert:job", Value: STATE_MACHINE_RUN.jobId },
    { Key: "seifert:stack", Value: STATE_MACHINE_RUN.stack },
    { Key: "seifert:plan", Value: STATE_MACHINE_RUN.planId },
    { Key: "seifert:phase", Value: STATE_MACHINE_RUN.phase },
  ],
};

type State = Record<string, unknown> & { Type: string };

/** Every state of a definition, nested branches included. */
function allStates(definition: {
  States: Record<string, State>;
}): Map<string, State> {
  const out = new Map<string, State>();
  const visit = (states: Record<string, State>) => {
    for (const [name, state] of Object.entries(states)) {
      if (out.has(name)) throw new Error(`duplicate state ${name}`);
      out.set(name, state);
      for (const branch of (state.Branches ?? []) as {
        States: Record<string, State>;
      }[])
        visit(branch.States);
    }
  };
  visit(definition.States);
  return out;
}

describe("orchestrator-sfn", () => {
  it("starts an execution named by the job ID with the job ID as its input", async () => {
    const { sfn, orchestrator } = world();
    const handle = await orchestrator.start({ jobId: "job-1" });
    expect(handle.id).toBe(
      "arn:aws:states:ap-northeast-1:111111111111:execution:seifert-jobs:job-1",
    );
    expect(sfn.calls[0]).toEqual({
      action: "StartExecution",
      body: {
        stateMachineArn: STATE_MACHINE,
        name: "job-1",
        input: '{"jobId":"job-1"}',
      },
    });
    // A closed execution's name: still this job's workflow.
    const execution = sfn.executions.get(handle.id);
    if (execution) execution.status = "SUCCEEDED";
    expect(await orchestrator.start({ jobId: "job-1" })).toEqual(handle);
  });

  it("resumes with SendTaskFailure for a failure outcome, and stops with StopExecution", async () => {
    const { sfn, orchestrator } = world();
    const handle = await orchestrator.start({ jobId: "job-2" });
    const token = sfn.openTask(handle.id);
    await orchestrator.resume({
      jobId: "job-2",
      token,
      outcome: { failure: { error: "Seifert.Rejected", cause: "no" } },
    });
    expect(sfn.calls.at(-1)).toEqual({
      action: "SendTaskFailure",
      body: { taskToken: token, error: "Seifert.Rejected", cause: "no" },
    });
    await orchestrator.stop({ jobId: "job-2" }, "cancelled by alice");
    expect(sfn.calls.at(-1)).toEqual({
      action: "StopExecution",
      body: {
        executionArn: handle.id,
        error: "Seifert.Stopped",
        cause: "cancelled by alice",
      },
    });
  });

  it("maps refusals and outages to orchestrator errors", async () => {
    const failing = create(
      { stateMachineArn: STATE_MACHINE },
      {
        credentials,
        fetch: async () =>
          new Response(JSON.stringify({ __type: "AccessDeniedException" }), {
            status: 400,
          }),
      },
    );
    await expect(failing.start({ jobId: "job-3" })).rejects.toBeInstanceOf(
      OrchestratorError,
    );
    await expect(failing.start({ jobId: "job-3" })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(() => create({ stateMachineArn: "arn:aws:states:x" })).toThrow(
      /state machine ARN/,
    );
  });

  it("generates the job workflow's state machine", () => {
    const definition = stateMachineDefinition({
      stepsFunctionArn: STEPS,
      executors: { ecs: { id: "executor-ecs", runTask: RUN_TASK } },
    }) as { States: Record<string, State>; StartAt: string };
    expect(definition).toMatchSnapshot();
    const states = allStates(definition);
    // Every transition names a state that exists.
    for (const [name, state] of states) {
      const targets = [
        state.Next,
        state.Default,
        ...((state.Choices ?? []) as { Next: string }[]).map((c) => c.Next),
        ...((state.Catch ?? []) as { Next: string }[]).map((c) => c.Next),
      ].filter((t): t is string => typeof t === "string");
      for (const target of targets)
        expect(states.has(target), `${name} -> ${target}`).toBe(true);
    }
    // Every task catches every error: steps and the run go to Finalize (Watch loops, Finalize fails).
    for (const [name, state] of states) {
      if (state.Type !== "Task" && state.Type !== "Parallel") continue;
      const catchers = (state.Catch ?? []) as {
        ErrorEquals: string[];
        Next: string;
      }[];
      expect(
        catchers.some((c) => c.ErrorEquals.includes("States.ALL")),
        name,
      ).toBe(true);
      if (name === "RunTask_ecs") continue;
      const expected = name.startsWith("Watch_")
        ? "WatchWait_ecs"
        : name === "Finalize"
          ? "FinalizeFailed"
          : name === "Notify"
            ? "Route"
            : // A review request that cannot be made leaves the review to the gate's deadline.
              name === "Review"
              ? "Gate"
              : "Finalize";
      expect(catchers.at(-1)?.Next, name).toBe(expected);
    }
    // Review (S11a) starts the review step without waiting for it and goes on to the gate.
    const review = states.get("Review") as State;
    expect(review.Resource).toBe("arn:aws:states:::lambda:invoke");
    expect(review.Arguments).toMatchObject({
      InvocationType: "Event",
      Payload: { step: "review", state: "{% $states.input %}" },
    });
    expect(review.Next).toBe("Gate");
    // GateWait hands the step its task token and waits until resumed or its timeout (the gate
    // then runs again); Notify gives up after its retries and goes on (`after`).
    const wait = states.get("GateWait") as State;
    expect(wait.Resource).toBe(
      "arn:aws:states:::lambda:invoke.waitForTaskToken",
    );
    expect(
      (wait.Arguments as { Payload: Record<string, unknown> }).Payload,
    ).toMatchObject({
      step: "gateWait",
      taskToken: "{% $states.context.Task.Token %}",
    });
    expect(wait.TimeoutSeconds).toBe("{% $states.input.gate.timeoutSeconds %}");
    expect(
      (wait.Catch as { ErrorEquals: string[]; Next: string }[])[0],
    ).toMatchObject({ ErrorEquals: ["States.Timeout"], Next: "Gate" });
    expect(wait.Next).toBe("Gate");
    const run = states.get("RunTask_ecs") as State;
    expect(run.Resource).toBe("arn:aws:states:::ecs:runTask.sync");
    expect(run.Arguments).toEqual(RUN_TASK);
    expect(run.TimeoutSeconds).toBe("{% $states.input.run.timeoutSeconds %}");
  });

  it("refuses executors it has no integration for, naming the setting", () => {
    expect(
      stateMachineIssues({
        ecs: { id: "executor-ecs", runTask: RUN_TASK },
        small: { id: "executor-lambda" },
        long: { id: "executor-codebuild" },
      }),
    ).toEqual([
      {
        path: "executors.small",
        message:
          "executor-lambda needs its module's arguments for the state machine",
      },
      {
        path: "executors.long",
        message: expect.stringMatching(
          /^CodeBuild is not supported: it runs build commands with a shell in the build image/,
        ),
      },
    ]);
    expect(() =>
      stateMachineDefinition({
        stepsFunctionArn: STEPS,
        executors: { small: { id: "executor-lambda" } },
      }),
    ).toThrow(/executors\.small/);
  });

  it("runs a Lambda executor through a synchronous lambda:invoke beside the ECS one", () => {
    const invoke = {
      FunctionName:
        "arn:aws:lambda:ap-northeast-1:111111111111:function:example-runner",
      InvocationType: "RequestResponse",
      Payload: { jobId: "{% $states.input.run.jobId %}" },
    };
    const definition = stateMachineDefinition({
      stepsFunctionArn: STEPS,
      executors: {
        ecs: { id: "executor-ecs", runTask: RUN_TASK },
        small: { id: "executor-lambda", runTask: invoke },
      },
    }) as { States: Record<string, State> };
    const choices = (
      definition.States.RunOn as unknown as { Choices: unknown[] }
    ).Choices;
    expect(choices).toEqual([
      {
        Condition: "{% $states.input.run.executor = 'ecs' %}",
        Next: "Run_ecs",
      },
      {
        Condition: "{% $states.input.run.executor = 'small' %}",
        Next: "Run_small",
      },
    ]);
    const branch = (
      definition.States.Run_small as unknown as {
        Branches: { States: Record<string, State> }[];
      }
    ).Branches[0]?.States.RunTask_small as State;
    expect(branch.Resource).toBe("arn:aws:states:::lambda:invoke");
    expect(branch.Arguments).toEqual(invoke);
    expect(branch.TimeoutSeconds).toBe(
      "{% $states.input.run.timeoutSeconds %}",
    );
    expect(branch.Retry).toBeUndefined();
    expect(branch.Next).toBe("RunnerStopped_small");
  });

  it("validates in an AWS deployment", () => {
    const deployment = exampleDeployment();
    deployment.orchestrator = sfnOrchestrator();
    expect(validateDeployment(deployment)).toEqual([]);
  });
});
