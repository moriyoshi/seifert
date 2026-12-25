import {
  deriveAccess,
  runnerInvocationSchema,
  STATE_MACHINE_RUN,
  validateDeployment,
} from "@moriyoshi/seifert-core";
import {
  exampleDeployment,
  MemoryStore,
  runExecutorContract,
  VirtualClock,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import {
  create,
  EXECUTOR_ID,
  invokePayload,
  lambdaExecutor,
  START_WINDOW_MS,
  statesInvokeArguments,
} from "./index.js";
import { fakeLambda } from "./test-support/fake-lambda.js";

const FUNCTION =
  "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-runner";
const credentials = () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
});

function world(maxTimeoutSec = 600) {
  const store = new MemoryStore();
  const lambda = fakeLambda({ functionName: FUNCTION, store });
  const executor = create(
    { functionName: FUNCTION, maxTimeoutSec },
    { store, fetch: lambda.fetch, credentials },
  );
  return { store, lambda, executor };
}

runExecutorContract("executor-lambda", () => {
  const { lambda, executor } = world();
  return {
    executor,
    maxTimeoutSec: 600,
    runner: (jobId) => lambda.runners.get(jobId),
    starts: () => lambda.invocations(),
    requests: () => lambda.calls.length,
    exitCodes: false,
  };
});

const exampleConfig = {
  vpcId: "vpc-0123456789abcdef0",
  subnets: ["subnet-0123456789abcdef0"],
  image: `111111111111.dkr.ecr.ap-northeast-1.amazonaws.com/seifert-runner@sha256:${"0".repeat(64)}`,
};

describe("executor-lambda", () => {
  it("builds one payload for the adapter and the state machine, which the runner accepts", () => {
    const payload = invokePayload({
      jobId: "job-1",
      stack: "prod-network",
      phase: "plan",
    });
    expect(payload).toEqual({
      jobId: "job-1",
      stack: "prod-network",
      planId: "-",
      phase: "plan",
      runId: "job-1.plan",
    });
    expect(runnerInvocationSchema.parse(payload)).toEqual(payload);
    expect(
      statesInvokeArguments({ functionName: FUNCTION }, STATE_MACHINE_RUN),
    ).toEqual({
      FunctionName: FUNCTION,
      InvocationType: "RequestResponse",
      Payload: {
        jobId: "{% $states.input.run.jobId %}",
        stack: "{% $states.input.run.stack %}",
        planId: "{% $states.input.run.planId %}",
        phase: "{% $states.input.run.phase %}",
        runId: "{% $states.input.run.runId %}",
      },
    });
  });

  it("sends the payload as an asynchronous invocation and nothing secret", async () => {
    const { lambda, executor } = world();
    const handle = await executor.start({
      jobId: "job-1",
      stack: "prod-network",
      kind: "apply",
      phase: "apply",
      planId: "plan-1",
      timeoutMs: 60_000,
    });
    expect(lambda.calls).toEqual([
      {
        functionName: FUNCTION,
        type: "Event",
        payload: invokePayload({
          jobId: "job-1",
          stack: "prod-network",
          planId: "plan-1",
          phase: "apply",
        }),
      },
    ]);
    expect(handle).toMatchObject({
      executor: EXECUTOR_ID,
      jobId: "job-1",
      phase: "apply",
      details: { functionName: FUNCTION },
    });
  });

  it("treats a run another invocation claimed as gone, and an unclaimed one as starting only for a while", async () => {
    const store = new MemoryStore();
    const clock = new VirtualClock(1_000_000);
    // A fake that queues the invocation but never runs it (Lambda's queue, a cold start).
    const queued: typeof fetch = async () =>
      new Response(null, {
        status: 202,
        headers: { "x-amzn-requestid": "req-queued" },
      });
    const executor = create(
      { functionName: FUNCTION },
      { store, fetch: queued, credentials, clock },
    );
    const handle = await executor.start({
      jobId: "job-9",
      stack: "s",
      kind: "plan",
      phase: "plan",
      timeoutMs: 1000,
    });
    expect((await executor.status(handle)).state).toBe("starting");
    expect(await executor.find({ jobId: "job-9", phase: "plan" })).toBeNull();
    // Cancelling it now leaves a stop request the runner sees when it claims the phase.
    await executor.cancel(handle, "early");
    expect((await store.readRunnerRecords("job-9")).stops?.plan?.reason).toBe(
      "early",
    );
    clock.advance(START_WINDOW_MS + 1);
    expect((await executor.status(handle)).state).toBe("gone");
    await store.runnerJournal("job-9").started({
      phase: "plan",
      at: clock.now(),
      invocation: "req-other",
      deadlineAt: clock.now() + 900_000,
    });
    expect((await executor.status(handle)).state).toBe("gone");
    const found = await executor.find({ jobId: "job-9", phase: "plan" });
    expect(found?.id).toBe("req-other");
    expect((await executor.status(found as never)).state).toBe("stopping");
    clock.advance(900_000 + 10_001);
    expect(await executor.status(found as never)).toEqual({
      state: "stopped",
      reason: "function-timeout",
    });
  });

  it("refuses handles of another executor or without a phase, and a function that is not an ARN", async () => {
    const { executor } = world();
    await expect(
      executor.status({
        executor: "executor-ecs",
        id: "x",
        jobId: "job-1",
        phase: "plan",
        startedAt: 0,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      executor.status({
        executor: EXECUTOR_ID,
        id: "x",
        jobId: "job-1",
        startedAt: 0,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(() =>
      create({ functionName: "seifert-runner" }, { store: new MemoryStore() }),
    ).toThrow(/ARN/);
    expect(() =>
      create(
        { functionName: FUNCTION, maxTimeoutSec: 841 },
        { store: new MemoryStore() },
      ),
    ).toThrow();
  });

  it("validates in a deployment within Lambda's limits, and states its capabilities", () => {
    const deployment = exampleDeployment();
    deployment.executors = { lambda: lambdaExecutor(exampleConfig) };
    expect(validateDeployment(deployment)).toEqual([]);
    expect(deployment.executors.lambda?.manifest.capabilities).toEqual({
      maxTimeoutSec: 840,
      ephemeralDiskGiB: 4,
      network: "private-subnets",
      gracefulCancel: true,
      minBackstopMarginSec: 240,
    });
    const grants = deriveAccess(deployment).grants.filter(
      (g) => g.selection === "executor-lambda",
    );
    expect(grants.map((g) => `${g.functionId}:${g.capability}`)).toEqual([
      "shared:control",
    ]);
    expect(() =>
      lambdaExecutor({ ...exampleConfig, maxTimeoutSec: 900 }),
    ).toThrow();
    expect(() =>
      lambdaExecutor({
        ...exampleConfig,
        image: `registry.example.com/seifert-runner@sha256:${"0".repeat(64)}`,
      }),
    ).toThrow(/ECR/);
    expect(() =>
      lambdaExecutor({ ...exampleConfig, ephemeralStorageMiB: 512 }),
    ).toThrow();
    expect(
      lambdaExecutor({ ...exampleConfig, ephemeralStorageMiB: 10240 }).manifest
        .capabilities.ephemeralDiskGiB,
    ).toBe(10);
  });

  it("gives the module the function's timeout and the state machine's arguments", () => {
    const selection = lambdaExecutor({ ...exampleConfig, maxTimeoutSec: 600 });
    const inputs = selection.infra.inputs(selection.config as never, {
      functions: [],
      selections: [],
    }) as Record<string, unknown>;
    expect(inputs).toMatchObject({
      timeout_sec: 660,
      memory_mib: 2048,
      ephemeral_storage_mib: 4096,
      architecture: "x86_64",
    });
    expect(JSON.parse(inputs.states_invoke_template as string)).toEqual(
      statesInvokeArguments(
        { functionName: "@@SEIFERT_LAMBDA_FUNCTION_ARN@@" },
        STATE_MACHINE_RUN,
      ),
    );
  });
});
