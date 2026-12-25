#!/usr/bin/env node
// Verification that Terraform cannot read the runner's own base credentials through /proc (ARCHITECTURE.md,
// "Runner", "Base credentials per executor"; S9). Terraform's `file()` reads any path its process may read,
// and `/proc/<pid>/environ` of a process with the same uid is readable, so a runner whose own environment
// holds credentials (the Lambda executor's `AWS_*` variables) or the key to them (the ECS task role's
// `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`) exposes them to configuration even though Terraform's own
// environment is built from nothing. The runner's mitigation is to re-exec itself (`process.execve`) with a
// scrubbed environment before any job work, handing the credentials over in a 0600 file it unlinks at once.
// This script shows the mechanism with its own code; the runner's entry point itself is run by
// verify-lambda-runtime.mjs (Lambda) and verify-ecs-handover.mjs (ECS, the runner as PID 1).
//
// It runs in the runner image (Linux, the image's Node and terraform, uid 65532, read-only root, /tmp a
// tmpfs), with fake credentials only; no network and no cloud account. Scenarios:
//   plain        the parent keeps the credentials in its environment (no mitigation): expected to leak
//   plain-init   the same under an init process as PID 1 (what ECS's initProcessEnabled ran before the S9
//                follow-up turned it off): expected to leak
//   execve       the parent re-execs itself with a scrubbed environment: expected not to leak
//   execve-init  the same under an init process: the init's own environment still leaks (see the journal)
// In each, Terraform (environment built from nothing, as the runner builds it) plans outputs that read
// /proc/<ppid>/environ (the ppid from /proc/self/stat), /proc/1/environ and every /proc/*/environ.
//
// Usage: node scripts/verify-runner-environ.mjs [image]   (default seifert-runner:dev; docker on PATH or
//   DOCKER=/path/to/docker; DOCKER_CONFIG as you need it). Exit code 0 when every scenario matches its
//   expectation.

import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SECRET = "AKIAFAKEFAKEFAKE0001";
const SECRET_KEY = "fakeSecretKeyThatMustNotLeak0000000000000";
const RELATIVE_URI = "/v2/credentials/0f0f0f0f-fake-relative-uri";
const here = fileURLToPath(import.meta.url);

const CONFIG = `
locals {
  ppid = split(" ", file("/proc/self/stat"))[3]
}
output "parent" {
  value = try(file("/proc/\${local.ppid}/environ"), "unreadable")
}
output "init" {
  value = try(file("/proc/1/environ"), "unreadable")
}
output "all" {
  value = try([for f in fileset("/proc", "*/environ") : try(file("/proc/\${f}"), "unreadable")], ["fileset failed"])
}
`;

/** In the container: run Terraform the way the runner does (an environment from nothing) and report. */
function runTerraform() {
  const work = mkdtempSync("/tmp/env-");
  writeFileSync(join(work, "main.tf"), CONFIG);
  const env = {
    PATH: "/opt/seifert/bin",
    HOME: work,
    TMPDIR: work,
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    CHECKPOINT_DISABLE: "1",
  };
  const tf = "/opt/seifert/bin/terraform";
  for (const args of [
    ["init", "-input=false", "-no-color"],
    ["plan", "-out=plan.bin", "-input=false", "-no-color"],
  ]) {
    const result = spawnSync(tf, args, { cwd: work, env, encoding: "utf8" });
    if (result.status !== 0) {
      console.log(JSON.stringify({ error: result.stderr || result.stdout }));
      return;
    }
  }
  const out = spawnSync(tf, ["show", "-json", "plan.bin"], {
    cwd: work,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  // The planned output values: what reaches the plan JSON Seifert stores and reviewers read.
  const outputs = JSON.parse(out.stdout).planned_values.outputs;
  const text = (value) => JSON.stringify(value);
  const leaks = (value) =>
    [SECRET, SECRET_KEY, RELATIVE_URI].filter((s) => text(value).includes(s));
  console.log(
    JSON.stringify({
      pid: process.pid,
      ownEnvironHasSecret: readFileSync(`/proc/${process.pid}/environ`, "utf8")
        .split("\0")
        .some((entry) => entry.includes(SECRET)),
      parent: leaks(outputs.parent.value),
      init: leaks(outputs.init.value),
      all: leaks(outputs.all.value),
      environsRead: outputs.all.value.filter((v) => v !== "unreadable").length,
    }),
  );
}

const role = process.argv[2];
if (role === "inner-plain") {
  runTerraform();
} else if (role === "inner-execve") {
  // The runner's mitigation: keep the credentials in a 0600 file, re-exec with a scrubbed environment.
  mkdirSync("/tmp/seifert-base", { mode: 0o700, recursive: true });
  const file = "/tmp/seifert-base/credentials.json";
  writeFileSync(
    file,
    JSON.stringify({
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    }),
    { mode: 0o600 },
  );
  process.execve(process.execPath, [process.execPath, here, "inner-after"], {
    SEIFERT_BASE_CREDENTIALS_FILE: file,
  });
} else if (role === "inner-after") {
  const file = process.env.SEIFERT_BASE_CREDENTIALS_FILE;
  const credentials = JSON.parse(readFileSync(file, "utf8"));
  unlinkSync(file);
  rmSync("/tmp/seifert-base", { recursive: true, force: true });
  if (credentials.accessKeyId !== SECRET) throw new Error("handover failed");
  runTerraform();
} else {
  // On the host: one docker run per scenario.
  const image = process.argv[2] ?? "seifert-runner:dev";
  const docker = process.env.DOCKER ?? "docker";
  const dir = dirname(here);
  const scenarios = [
    { name: "plain", inner: "inner-plain", init: false, expectLeak: true },
    { name: "plain-init", inner: "inner-plain", init: true, expectLeak: true },
    { name: "execve", inner: "inner-execve", init: false, expectLeak: false },
    // With an init process as PID 1, the init's environ still holds the values: only the runner's
    // own (and its parent's) are scrubbed. Expected to leak through /proc/1/environ.
    {
      name: "execve-init",
      inner: "inner-execve",
      init: true,
      expectLeak: true,
    },
  ];
  let failed = 0;
  for (const scenario of scenarios) {
    const args = [
      "run",
      "--rm",
      "--read-only",
      "--tmpfs",
      "/tmp",
      "--cap-drop",
      "ALL",
      "--network",
      "none",
      ...(scenario.init ? ["--init"] : []),
      "-v",
      `${dir}:/h:ro`,
      "-e",
      `AWS_ACCESS_KEY_ID=${SECRET}`,
      "-e",
      `AWS_SECRET_ACCESS_KEY=${SECRET_KEY}`,
      "-e",
      `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=${RELATIVE_URI}`,
      "--entrypoint",
      "/nodejs/bin/node",
      image,
      "/h/verify-runner-environ.mjs",
      scenario.inner,
    ];
    const output = await new Promise((ok) => {
      const child = spawn(docker, args, { stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      child.stdout.on("data", (chunk) => {
        text += chunk;
      });
      child.stderr.on("data", (chunk) => {
        text += chunk;
      });
      child.on("close", (code) => ok({ code, text }));
    });
    let result;
    try {
      result = JSON.parse(output.text.trim().split("\n").at(-1));
    } catch {
      result = { error: output.text };
    }
    const leaked =
      !result.error &&
      (result.parent.length > 0 ||
        result.init.length > 0 ||
        result.all.length > 0);
    const ok = !result.error && leaked === scenario.expectLeak;
    if (!ok) failed++;
    console.log(
      `${ok ? "ok  " : "FAIL"} ${scenario.name}: ${JSON.stringify(result)}`,
    );
  }
  process.exit(failed ? 1 : 0);
}
