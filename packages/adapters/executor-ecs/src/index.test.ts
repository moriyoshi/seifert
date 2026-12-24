import {
  deriveAccess,
  RUNNER_JOB_ID_ENV,
  validateDeployment,
} from "@moriyoshi/seifert-core";
import {
  exampleDeployment,
  runExecutorContract,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import {
  create,
  ecsExecutor,
  runTaskRequest,
  toStatesParameters,
} from "./index.js";
import { fakeEcs } from "./test-support/fake-ecs.js";

const CLUSTER =
  "arn:aws:ecs:ap-northeast-1:111111111111:cluster/seifert-runner";
const credentials = () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
});
const settings = {
  cluster: CLUSTER,
  taskDefinition: "seifert-runner",
  subnets: ["subnet-0123456789abcdef0"],
  securityGroups: ["sg-0123456789abcdef0"],
};

function world(maxTimeoutSec = 3600) {
  const ecs = fakeEcs({ cluster: CLUSTER });
  const executor = create(
    { ...settings, maxTimeoutSec },
    { fetch: ecs.fetch, credentials },
  );
  return { ecs, executor };
}

runExecutorContract("executor-ecs", () => {
  const { ecs, executor } = world();
  return {
    executor,
    maxTimeoutSec: 3600,
    runner: (jobId) => ecs.runners.get(jobId),
    starts: () => ecs.tasks.size,
    requests: () => ecs.calls.length,
  };
});

const exampleConfig = {
  vpcId: "vpc-0123456789abcdef0",
  subnets: ["subnet-0123456789abcdef0"],
  image: `111111111111.dkr.ecr.ap-northeast-1.amazonaws.com/seifert-runner@sha256:${"0".repeat(64)}`,
};

describe("executor-ecs", () => {
  it("builds one RunTask request for the adapter and the state machine", () => {
    const request = runTaskRequest(
      { ...settings, containerName: "runner" },
      {
        jobId: "job-1",
        stack: "prod-network",
        planId: "plan-1",
        phase: "plan",
      },
    );
    expect(request).toEqual({
      cluster: CLUSTER,
      taskDefinition: "seifert-runner",
      launchType: "FARGATE",
      platformVersion: "LATEST",
      count: 1,
      startedBy: "seifert-runner",
      clientToken: "job-1.plan",
      enableExecuteCommand: false,
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: ["subnet-0123456789abcdef0"],
          securityGroups: ["sg-0123456789abcdef0"],
          assignPublicIp: "DISABLED",
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: "runner",
            environment: [
              { name: RUNNER_JOB_ID_ENV, value: "job-1" },
              { name: "SEIFERT_STACK", value: "prod-network" },
              { name: "SEIFERT_PLAN_ID", value: "plan-1" },
            ],
          },
        ],
      },
      tags: [
        { key: "seifert:job", value: "job-1" },
        { key: "seifert:stack", value: "prod-network" },
        { key: "seifert:plan", value: "plan-1" },
        { key: "seifert:phase", value: "plan" },
      ],
    });
    const states = toStatesParameters(
      runTaskRequest(
        { ...settings, containerName: "runner" },
        {
          jobId: "{% $states.input.jobId %}",
          stack: "{% $states.input.stack %}",
          phase: "{% $states.input.phase %}",
          runId: "{% $states.input.runId %}",
        },
      ),
    );
    expect(states).toMatchObject({
      Cluster: CLUSTER,
      LaunchType: "FARGATE",
      ClientToken: "{% $states.input.runId %}",
      NetworkConfiguration: {
        AwsvpcConfiguration: {
          AssignPublicIp: "DISABLED",
          Subnets: settings.subnets,
        },
      },
      Overrides: {
        ContainerOverrides: [
          {
            Name: "runner",
            Environment: [
              { Name: "SEIFERT_JOB_ID", Value: "{% $states.input.jobId %}" },
              { Name: "SEIFERT_STACK", Value: "{% $states.input.stack %}" },
              { Name: "SEIFERT_PLAN_ID", Value: "-" },
            ],
          },
        ],
      },
      Tags: [
        { Key: "seifert:job", Value: "{% $states.input.jobId %}" },
        { Key: "seifert:stack", Value: "{% $states.input.stack %}" },
        { Key: "seifert:plan", Value: "-" },
        { Key: "seifert:phase", Value: "{% $states.input.phase %}" },
      ],
    });
  });

  it("sends the adapter's RunTask exactly as built, and stops through StopTask", async () => {
    const { ecs, executor } = world();
    const handle = await executor.start({
      jobId: "job-1",
      stack: "prod-network",
      kind: "apply",
      phase: "apply",
      planId: "plan-1",
      timeoutMs: 60_000,
    });
    expect(ecs.calls[0]?.action).toBe("RunTask");
    expect(ecs.calls[0]?.body).toEqual(
      runTaskRequest(
        { ...settings, containerName: "runner" },
        {
          jobId: "job-1",
          stack: "prod-network",
          planId: "plan-1",
          phase: "apply",
        },
      ),
    );
    expect(handle.details).toEqual({ cluster: CLUSTER });
    await executor.cancel(handle, "x".repeat(300));
    const stop = ecs.calls.find((c) => c.action === "StopTask");
    expect(stop?.body).toMatchObject({ cluster: CLUSTER, task: handle.id });
    expect(String(stop?.body.reason).length).toBe(255);
  });

  it("ignores a task that carries another job's tag", async () => {
    const { ecs, executor } = world();
    const handle = await executor.start({
      jobId: "job-1",
      stack: "s",
      kind: "plan",
      phase: "plan",
      timeoutMs: 1000,
    });
    const status = await executor.status({ ...handle, jobId: "job-2" });
    expect(status.state).toBe("gone");
    await executor.cancel({ ...handle, jobId: "job-2" });
    expect(ecs.runners.get("job-1")?.signals).toEqual([]);
  });

  it("validates in a deployment with Fargate's limits, and states its capabilities", () => {
    const deployment = exampleDeployment();
    deployment.executors = { ecs: ecsExecutor(exampleConfig) };
    expect(validateDeployment(deployment)).toEqual([]);
    expect(deployment.executors.ecs?.manifest.capabilities).toEqual({
      maxTimeoutSec: 86400,
      ephemeralDiskGiB: 21,
      network: "private-subnets",
      gracefulCancel: true,
      minBackstopMarginSec: 240,
    });
    const grants = deriveAccess(deployment).grants.filter(
      (g) => g.selection === "executor-ecs",
    );
    expect(grants.map((g) => `${g.functionId}:${g.capability}`)).toEqual([
      "shared:control",
    ]);
    expect(() =>
      ecsExecutor({ ...exampleConfig, cpu: 1024, memoryMiB: 1024 }),
    ).toThrow(/memoryMiB|2048 to 8192/);
    expect(() => ecsExecutor({ ...exampleConfig, cpu: 300 })).toThrow(
      /Fargate CPU/,
    );
    expect(() => ecsExecutor({ ...exampleConfig, subnets: [] })).toThrow();
    expect(() =>
      ecsExecutor({ ...exampleConfig, image: "seifert-runner:latest" }),
    ).toThrow(/digest/);
    expect(
      ecsExecutor({ ...exampleConfig, maxTimeoutSec: 7200 }).manifest
        .capabilities.maxTimeoutSec,
    ).toBe(7200);
  });

  it("hands the runner's derived policies to the job role", () => {
    const deployment = exampleDeployment();
    const selection = ecsExecutor(exampleConfig);
    deployment.executors = { ecs: selection };
    const inputs = selection.infra.inputs(selection.config as never, {
      functions: [
        {
          id: "runner",
          roles: ["runner"],
          policies: [
            {
              functionId: "runner",
              selection: "blob",
              capability: "job-read",
              purpose: "primary",
              policyOutput: { name: "p" } as never,
            },
          ],
        } as never,
      ],
    });
    expect(inputs).toMatchObject({
      vpc_id: exampleConfig.vpcId,
      subnet_ids: exampleConfig.subnets,
      cpu: 1024,
      memory: 2048,
      architecture: "X86_64",
      ephemeral_storage_gib: 21,
      job_role_policies: [{ name: "p" }],
    });
  });
});
