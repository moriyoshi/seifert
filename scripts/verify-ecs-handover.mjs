#!/usr/bin/env node
// The runner image run as an ECS task's container would run it, offline (ARCHITECTURE.md, "Runner", "Base
// credentials per executor"; S9 follow-up). ECS puts the task role's `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` and
// the task metadata endpoints in the container's environment; without an init process (`initProcessEnabled` off)
// the runner is PID 1. The runner must hand them over (re-exec without them, a 0600 file unlinked at once), refuse
// to start while any readable /proc/<pid>/environ still holds one, and keep using the container credentials
// endpoint from memory.
//
// Two containers of the runner image, both with a read-only root, /tmp a tmpfs, no capabilities, uid 65532 and no
// network beyond a shared loopback: a fake ECS credentials agent (this script, `agent`), and the runner with its
// image entry point (`/nodejs/bin/node /opt/seifert/runner.mjs`, PID 1), joined to the agent's network namespace
// (`--network container:`) but not to its PID namespace. The runner gets a fake relative URI, the metadata
// variables and, so that it can reach the agent on loopback, `AWS_CONTAINER_CREDENTIALS_FULL_URI` with
// `AWS_CONTAINER_AUTHORIZATION_TOKEN` (169.254.170.2 cannot be bound here). Fake values only; no cloud account.
//
// Scenarios:
//   pid1      the runner is PID 1: it hands over and starts, and asks the agent for the base credentials with the
//             handed-over full URI and token. While the agent holds that request, a probe (`docker exec`, which
//             itself carries the container's environment and is skipped) finds no /proc/<pid>/environ holding any
//             of the values, PID 1 is the runner (its command line), and PID 1 catches SIGTERM and SIGINT
//             (/proc/1/status SigCgt), which the kernel delivers to a namespace's init only when it handles them.
//             Then the runner fails at its STS call (no network) without printing a value.
//   init      the same under `docker run --init` (docker-init, what `initProcessEnabled` runs as PID 1 with the
//             container's environment): the runner refuses to start, naming process 1, and never asks the agent.
//   orphan    the runner is PID 1 again; the probe leaves an orphan behind (a process whose parent exits first, so
//             it is re-parented to PID 1) that then exits: whether PID 1 reaps it is reported. Node does not
//             reap processes that are not its own children (libuv waits by PID for the children it spawned), so
//             this is expected to show a zombie: the finding recorded in the journal.
//
// Usage: node scripts/verify-ecs-handover.mjs [image]   (default seifert-runner:dev; DOCKER=/path/to/docker and
//   DOCKER_CONFIG as you need them). Exit code 0 when every scenario behaves as described.

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const RELATIVE_URI = "/v2/credentials/0f0f0f0f-fake-ecs-relative-uri";
const FULL_URI = "http://127.0.0.1:51679/v2/credentials/fake-full-uri-0001";
const TOKEN = "fake-ecs-authorization-token-0001";
const METADATA_V4 = "http://169.254.170.2/v4/fake-ecs-task-metadata-0001";
const METADATA = "http://169.254.170.2/v3/fake-ecs-task-metadata-0001";
const AGENT_URI = "http://169.254.170.2/api/fake-ecs-agent-0001";
const VALUES = [
  RELATIVE_URI,
  FULL_URI,
  TOKEN,
  METADATA_V4,
  METADATA,
  AGENT_URI,
];
const TASK_KEY = "ASIAFAKEECSTASKROLE01";
const TASK_SECRET = "fakeEcsTaskRoleSecretThatMustNotLeak0000";
const HOLD_MS = 6000;
const here = fileURLToPath(import.meta.url);

const SETTINGS = {
  SEIFERT_JOB_ID: "job-1",
  SEIFERT_STACK: "prod-network",
  SEIFERT_PLAN_ID: "plan-1",
  SEIFERT_REGION: "ap-northeast-1",
  SEIFERT_SOURCES: "{}",
  SEIFERT_JOB_ROLE_ARN:
    "arn:aws:iam::111111111111:role/seifert-example-runner-job",
  SEIFERT_STORE_TABLE: "seifert-example",
  SEIFERT_BLOB_BUCKET: "seifert-example-blob",
  SEIFERT_VAULT_KEY_ID:
    "arn:aws:kms:ap-northeast-1:111111111111:key/00000000-0000-0000-0000-000000000000",
  SEIFERT_VAULT_MAC_KEY_ID:
    "arn:aws:kms:ap-northeast-1:111111111111:key/00000000-0000-0000-0000-000000000001",
};

const ECS_ENV = {
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: RELATIVE_URI,
  AWS_CONTAINER_CREDENTIALS_FULL_URI: FULL_URI,
  AWS_CONTAINER_AUTHORIZATION_TOKEN: TOKEN,
  ECS_CONTAINER_METADATA_URI: METADATA,
  ECS_CONTAINER_METADATA_URI_V4: METADATA_V4,
  ECS_AGENT_URI: AGENT_URI,
  AWS_EXECUTION_ENV: "AWS_ECS_FARGATE",
  AWS_REGION: "ap-northeast-1",
  AWS_DEFAULT_REGION: "ap-northeast-1",
};

/** In the agent container: log each request, hold it, then answer with fake task role credentials. */
async function agent() {
  const server = createServer((request, response) => {
    console.log(
      JSON.stringify({
        request: request.url,
        authorization: request.headers.authorization ?? null,
      }),
    );
    setTimeout(() => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          AccessKeyId: TASK_KEY,
          SecretAccessKey: TASK_SECRET,
          Token: "fake",
          Expiration: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    }, HOLD_MS);
  });
  await new Promise((ok) => server.listen(51679, "127.0.0.1", ok));
  console.log(JSON.stringify({ listening: true }));
}

/** In the runner container (`docker exec`): what Terraform could read, and PID 1's state. */
function probe(withOrphan) {
  const self = String(process.pid);
  const leaks = [];
  let read = 0;
  for (const pid of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(pid) || pid === self) continue;
    let text;
    try {
      text = readFileSync(`/proc/${pid}/environ`, "latin1");
    } catch {
      continue;
    }
    read += 1;
    const found = VALUES.filter((v) => text.includes(v));
    if (found.length) leaks.push({ pid, found });
  }
  const status = readFileSync("/proc/1/status", "utf8");
  const caught = BigInt(
    `0x${/SigCgt:\s*([0-9a-f]+)/.exec(status)?.[1] ?? "0"}`,
  );
  const catches = (signal) => (caught & (1n << BigInt(signal - 1))) !== 0n;
  const result = {
    environsRead: read,
    leaks,
    pid1: readFileSync("/proc/1/cmdline", "utf8").split("\0").filter(Boolean),
    pid1CatchesSigterm: catches(15),
    pid1CatchesSigint: catches(2),
  };
  if (!withOrphan) {
    console.log(JSON.stringify(result));
    return;
  }
  // A child that starts a grandchild and exits at once: the grandchild is re-parented to PID 1 and exits
  // 300 ms later. Then look for zombies whose parent is PID 1.
  spawnSync(
    process.execPath,
    [
      "-e",
      `require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 300)"], { detached: true, stdio: "ignore" }).unref()`,
    ],
    { stdio: "ignore" },
  );
  const until = Date.now() + 1500;
  while (Date.now() < until) {
    /* wait for the grandchild to exit */
  }
  const zombies = [];
  for (const pid of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(pid)) continue;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z") zombies.push({ pid, ppid: fields[1] });
    } catch {}
  }
  console.log(JSON.stringify({ ...result, zombies }));
}

function docker(args, options = {}) {
  const bin = process.env.DOCKER ?? "docker";
  return spawnSync(bin, args, { encoding: "utf8", ...options });
}

/** Run until `predicate(logs)` holds or the deadline passes; returns the logs. */
async function waitLogs(name, predicate, timeoutMs) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const logs = docker(["logs", name]);
    const text = `${logs.stdout}${logs.stderr}`;
    if (predicate(text) || Date.now() > until) return text;
    await new Promise((ok) => setTimeout(ok, 100));
  }
}

const SANDBOX = [
  "--read-only",
  "--tmpfs",
  "/tmp",
  "--cap-drop",
  "ALL",
  "--user",
  "65532:65532",
];

async function scenario(image, name) {
  const suffix = `${process.pid}-${name}`;
  const agentName = `seifert-ecs-agent-${suffix}`;
  const runnerName = `seifert-ecs-runner-${suffix}`;
  const env = Object.entries({ ...ECS_ENV, ...SETTINGS }).flatMap(([k, v]) => [
    "-e",
    `${k}=${v}`,
  ]);
  try {
    const started = docker([
      "run",
      "-d",
      "--name",
      agentName,
      ...SANDBOX,
      "--network",
      "none",
      "-v",
      `${dirname(here)}:/h:ro`,
      "--entrypoint",
      "/nodejs/bin/node",
      image,
      "/h/verify-ecs-handover.mjs",
      "agent",
    ]);
    if (started.status !== 0) return { error: started.stderr };
    await waitLogs(agentName, (t) => t.includes('"listening"'), 10_000);
    const runner = docker([
      "run",
      "-d",
      "--name",
      runnerName,
      ...SANDBOX,
      "--network",
      `container:${agentName}`,
      ...(name === "init" ? ["--init"] : []),
      "-v",
      `${dirname(here)}:/h:ro`,
      ...env,
      image,
    ]);
    if (runner.status !== 0) return { error: runner.stderr };
    let probed = null;
    if (name !== "init") {
      await waitLogs(agentName, (t) => t.includes('"request"'), 15_000);
      const out = docker([
        "exec",
        runnerName,
        "/nodejs/bin/node",
        "/h/verify-ecs-handover.mjs",
        name === "orphan" ? "probe-orphan" : "probe",
      ]);
      try {
        probed = JSON.parse(out.stdout.trim().split("\n").at(-1));
      } catch {
        probed = { error: out.stdout + out.stderr };
      }
    }
    const waited = docker(["wait", runnerName], { timeout: 60_000 });
    const exitCode = Number(waited.stdout.trim());
    const runnerLogs = docker(["logs", runnerName]);
    const runnerText = `${runnerLogs.stdout}${runnerLogs.stderr}`;
    const agentLogs = docker(["logs", agentName]).stdout;
    const requests = agentLogs
      .split("\n")
      .filter((l) => l.includes('"request"'))
      .map((l) => JSON.parse(l));
    return {
      exitCode,
      requests,
      probed,
      runnerSaid: runnerText
        .split("\n")
        .filter((line) => line.startsWith("seifert-runner:"))
        .at(-1)
        ?.slice(0, 300),
      runnerWarnings: runnerText
        .split("\n")
        .filter((line) => /Warning/.test(line))
        .map((line) => line.slice(0, 200)),
      runnerPrintedAValue: [...VALUES, TASK_SECRET].some((v) =>
        runnerText.includes(v),
      ),
    };
  } finally {
    docker(["rm", "-f", runnerName]);
    docker(["rm", "-f", agentName]);
  }
}

const role = process.argv[2];
if (role === "agent") {
  await agent();
} else if (role === "probe" || role === "probe-orphan") {
  probe(role === "probe-orphan");
} else {
  const image = process.argv[2] ?? "seifert-runner:dev";
  const checks = {
    pid1: (r) =>
      r.requests.length === 1 &&
      r.requests[0].request === new URL(FULL_URI).pathname &&
      r.requests[0].authorization === TOKEN &&
      r.probed?.environsRead >= 1 &&
      r.probed.leaks.length === 0 &&
      r.probed.pid1.join(" ") === "/nodejs/bin/node /opt/seifert/runner.mjs" &&
      r.probed.pid1CatchesSigterm &&
      r.probed.pid1CatchesSigint &&
      r.exitCode === 2 &&
      !r.runnerPrintedAValue,
    init: (r) =>
      r.requests.length === 0 &&
      r.exitCode === 2 &&
      /refusing to start: the base credentials are readable in \/proc\/<pid>\/environ of process 1\b/.test(
        r.runnerSaid ?? "",
      ) &&
      !r.runnerPrintedAValue,
    // Expected to show the zombie (the finding), with the handover otherwise as in pid1.
    orphan: (r) =>
      r.probed?.leaks?.length === 0 &&
      r.probed.zombies?.some((z) => z.ppid === "1"),
  };
  let failed = 0;
  for (const name of ["pid1", "init", "orphan"]) {
    const result = await scenario(image, name);
    const ok = !result.error && checks[name](result);
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(result)}`);
  }
  process.exit(failed ? 1 : 0);
}
