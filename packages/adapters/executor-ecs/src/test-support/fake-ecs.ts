import { FakeRunner } from "@moriyoshi/seifert-testing";

/**
 * An offline fake of the ECS JSON 1.1 API (`RunTask`, `DescribeTasks`, `StopTask`, `ListTasks` by `startedBy` and `desiredStatus`) behind a
 * `fetch` function, following the documented shapes. Each task runs a {@link FakeRunner} with the
 * environment of the runner container's override. A task is `PROVISIONING` when created and
 * `RUNNING` once described; `StopTask` sets `desiredStatus` to `STOPPED`, sends the runner SIGTERM
 * and, `stopTimeoutMs` later, SIGKILL (ECS's `stopTimeout`); the task is `STOPPED` with the
 * container's exit code once the runner exits. `clientToken` makes `RunTask` idempotent. Requests
 * must carry a SigV4 `Authorization` header (the signature itself is not checked).
 */
export interface FakeTask {
  taskArn: string;
  lastStatus: string;
  desiredStatus: string;
  stopCode?: string;
  runner: FakeRunner;
  tags: { key: string; value: string }[];
  request: Record<string, unknown>;
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/x-amz-json-1.1" },
  });
const fail = (type: string) => reply({ __type: type, message: type }, 400);

export function fakeEcs(options: { cluster: string; stopTimeoutMs?: number }) {
  const tasks = new Map<string, FakeTask>();
  const byToken = new Map<string, string>();
  const runners = new Map<string, FakeRunner>();
  const calls: { action: string; body: Record<string, unknown> }[] = [];
  let next = 0;
  const account = options.cluster.split(":")[4];
  const region = options.cluster.split(":")[3];
  const clusterName = options.cluster.split("/").at(-1);

  const view = (task: FakeTask) => ({
    taskArn: task.taskArn,
    clusterArn: options.cluster,
    lastStatus: task.lastStatus,
    desiredStatus: task.desiredStatus,
    ...(task.stopCode ? { stopCode: task.stopCode } : {}),
    containers: [
      {
        name: "runner",
        lastStatus: task.lastStatus,
        ...(task.runner.exitCode === undefined
          ? {}
          : { exitCode: task.runner.exitCode }),
      },
    ],
    tags: task.tags,
  });

  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "))
      return fail("UnrecognizedClientException");
    const action =
      headers
        .get("x-amz-target")
        ?.replace(/^AmazonEC2ContainerServiceV20141113\./, "") ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<
      string,
      unknown
    >;
    calls.push({ action, body });
    if (body.cluster !== options.cluster)
      return fail("ClusterNotFoundException");
    if (action === "RunTask") {
      const token = String(body.clientToken ?? "");
      const existing = token ? byToken.get(token) : undefined;
      if (existing)
        return reply({
          tasks: [view(tasks.get(existing) as FakeTask)],
          failures: [],
        });
      const overrides = (body.overrides ?? {}) as {
        containerOverrides?: {
          name: string;
          environment?: { name: string; value: string }[];
        }[];
      };
      const container = overrides.containerOverrides?.find(
        (c) => c.name === "runner",
      );
      if (!container) return fail("InvalidParameterException");
      const environment = Object.fromEntries(
        (container.environment ?? []).map(({ name, value }) => [name, value]),
      );
      const runner = new FakeRunner(environment);
      const taskArn = `arn:aws:ecs:${region}:${account}:task/${clusterName}/${(++next).toString(16).padStart(32, "0")}`;
      const task: FakeTask = {
        taskArn,
        lastStatus: "PROVISIONING",
        desiredStatus: "RUNNING",
        runner,
        tags: (body.tags ?? []) as FakeTask["tags"],
        request: body,
      };
      runner.onExit(() => {
        task.lastStatus = "STOPPED";
        task.desiredStatus = "STOPPED";
        task.stopCode ??= "EssentialContainerExited";
      });
      tasks.set(taskArn, task);
      if (token) byToken.set(token, taskArn);
      if (environment.SEIFERT_JOB_ID)
        runners.set(environment.SEIFERT_JOB_ID, runner);
      return reply({ tasks: [view(task)], failures: [] });
    }
    if (action === "DescribeTasks") {
      const found = [];
      const failures = [];
      for (const arn of (body.tasks ?? []) as string[]) {
        const task = tasks.get(arn);
        if (!task) {
          failures.push({ arn, reason: "MISSING" });
          continue;
        }
        if (task.lastStatus === "PROVISIONING") task.lastStatus = "RUNNING";
        found.push(view(task));
      }
      return reply({ tasks: found, failures });
    }
    if (action === "ListTasks") {
      const arns = [...tasks.values()]
        .filter(
          (task) =>
            String(task.request.startedBy) === body.startedBy &&
            (body.desiredStatus === "STOPPED") ===
              (task.desiredStatus === "STOPPED"),
        )
        .map((task) => task.taskArn);
      return reply({ taskArns: arns });
    }
    if (action === "StopTask") {
      const task = tasks.get(String(body.task));
      if (!task) return fail("InvalidParameterException");
      if (task.desiredStatus !== "STOPPED") {
        task.desiredStatus = "STOPPED";
        task.stopCode = "UserInitiated";
        if (task.lastStatus !== "STOPPED") task.lastStatus = "DEACTIVATING";
        task.runner.signal("SIGTERM");
        setTimeout(
          () => task.runner.signal("SIGKILL"),
          options.stopTimeoutMs ?? 1000,
        );
      }
      return reply({ task: view(task) });
    }
    return fail("UnknownOperationException");
  };
  return { fetch, tasks, runners, calls };
}
