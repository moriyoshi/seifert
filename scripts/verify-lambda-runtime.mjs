#!/usr/bin/env node
// The runner image's Lambda mode run for real, offline (ARCHITECTURE.md, "The Lambda executor (S9)"). In the
// runner image (read-only root, /tmp a tmpfs, no network), this script plays Lambda's init: it serves a fake
// runtime API on loopback and starts the image's entry point (`/nodejs/bin/node /opt/seifert/runner.mjs`) with
// `AWS_LAMBDA_RUNTIME_API`, fake base credentials and the function's static settings, as Lambda does. Fake
// credentials only; no cloud account, no network.
//
// Scenarios:
//   clean-init    the init keeps no credentials in its own environment (the credentials are only in the
//                 runner's): the runner hands them over, finds no readable environ holding them, takes the
//                 invocation, and posts an invocation error (its job-role STS call cannot reach AWS); while it
//                 waits for the next invocation, no /proc/<pid>/environ holds the credentials.
//   leaky-init    the init holds the credentials in its own environment (PID 1, docker -e): the runner refuses
//                 to start with the init error Runtime.CredentialsExposed and takes no invocation.
//
// Usage: node scripts/verify-lambda-runtime.mjs [image]   (default seifert-runner:dev; DOCKER, DOCKER_CONFIG as
//   needed). Exit code 0 when both scenarios behave as described.

import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const KEY_ID = "ASIAFAKEFAKEFAKE0002";
const SECRET = "fakeLambdaSecretThatMustNotLeak000000000";
const TOKEN = "fakeLambdaSessionTokenThatMustNotLeak0000";
const here = fileURLToPath(import.meta.url);

const SETTINGS = {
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

function leakingEnvirons(self) {
  const found = [];
  for (const pid of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(pid) || pid === String(self)) continue;
    let text;
    try {
      text = readFileSync(`/proc/${pid}/environ`, "latin1");
    } catch {
      continue;
    }
    if ([KEY_ID, SECRET, TOKEN].some((s) => text.includes(s))) found.push(pid);
  }
  return found;
}

async function inner(scenario) {
  const events = [];
  let served = 0;
  let nextWaiting = null;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      events.push({ method: request.method, url: request.url, body });
      if (request.url === "/2018-06-01/runtime/invocation/next") {
        if (served++ === 0) {
          response.setHeader("lambda-runtime-aws-request-id", "req-0001");
          response.setHeader("lambda-runtime-invocation-id", "inv-0001");
          response.setHeader(
            "lambda-runtime-deadline-ms",
            String(Date.now() + 120_000),
          );
          response.end(
            JSON.stringify({
              jobId: "job-1",
              stack: "prod-network",
              planId: "plan-1",
              phase: "plan",
              runId: "job-1.plan",
            }),
          );
        } else nextWaiting = response; // held open, as Lambda does between invocations
        return;
      }
      response.statusCode = 202;
      response.end('{"status":"OK"}');
    });
  });
  await new Promise((ok) => server.listen(9001, "127.0.0.1", ok));
  const child = spawn("/nodejs/bin/node", ["/opt/seifert/runner.mjs"], {
    env: {
      AWS_LAMBDA_RUNTIME_API: "127.0.0.1:9001",
      AWS_ACCESS_KEY_ID: KEY_ID,
      AWS_SECRET_ACCESS_KEY: SECRET,
      AWS_SESSION_TOKEN: TOKEN,
      AWS_REGION: "ap-northeast-1",
      AWS_LAMBDA_FUNCTION_NAME: "seifert-example-runner",
      ...SETTINGS,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((ok) => child.on("exit", (code) => ok(code)));
  const deadline = Date.now() + 60_000;
  let leaks = null;
  for (;;) {
    if (Date.now() > deadline) break;
    if (
      scenario === "leaky-init" &&
      events.some((e) => e.url.endsWith("/init/error"))
    )
      break;
    if (nextWaiting) {
      leaks = leakingEnvirons(process.pid);
      break;
    }
    if (child.exitCode !== null) break;
    await new Promise((ok) => setTimeout(ok, 100));
  }
  child.kill("SIGKILL");
  const code = await exited;
  nextWaiting?.destroy();
  server.close();
  const posts = events
    .filter((e) => e.method === "POST")
    .map((e) => {
      let body;
      try {
        body = JSON.parse(e.body);
      } catch {
        body = e.body;
      }
      return {
        url: e.url,
        errorType: body?.errorType,
        message: body?.errorMessage,
      };
    });
  console.log(
    JSON.stringify({
      runnerPid: child.pid,
      exitCode: code,
      nextCalls: events.filter((e) => e.url.endsWith("/invocation/next"))
        .length,
      posts,
      leaks,
      stderrHasSecret: [SECRET, TOKEN].some((s) => stderr.includes(s)),
    }),
  );
}

const role = process.argv[2];
if (role === "inner") {
  await inner(process.argv[3]);
} else {
  const image = process.argv[2] ?? "seifert-runner:dev";
  const docker = process.env.DOCKER ?? "docker";
  const run = (scenario) =>
    new Promise((ok) => {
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
        ...(scenario === "leaky-init"
          ? [
              "-e",
              `AWS_ACCESS_KEY_ID=${KEY_ID}`,
              "-e",
              `AWS_SECRET_ACCESS_KEY=${SECRET}`,
              "-e",
              `AWS_SESSION_TOKEN=${TOKEN}`,
            ]
          : []),
        "-v",
        `${dirname(here)}:/h:ro`,
        "--entrypoint",
        "/nodejs/bin/node",
        image,
        "/h/verify-lambda-runtime.mjs",
        "inner",
        scenario,
      ];
      const child = spawn(docker, args, { stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      child.stdout.on("data", (c) => {
        text += c;
      });
      child.stderr.on("data", (c) => {
        text += c;
      });
      child.on("close", () => ok(text));
    });
  let failed = 0;
  for (const scenario of ["clean-init", "leaky-init"]) {
    const text = await run(scenario);
    let result;
    try {
      result = JSON.parse(text.trim().split("\n").at(-1));
    } catch {
      result = { error: text };
    }
    const ok =
      scenario === "clean-init"
        ? result.nextCalls === 2 &&
          result.posts.length === 1 &&
          result.posts[0].url ===
            "/2018-06-01/runtime/invocation/req-0001/error" &&
          result.posts[0].errorType === "Runtime.RunnerError" &&
          Array.isArray(result.leaks) &&
          result.leaks.length === 0 &&
          !result.stderrHasSecret
        : result.nextCalls === 0 &&
          result.posts.length === 1 &&
          result.posts[0].url === "/2018-06-01/runtime/init/error" &&
          result.posts[0].errorType === "Runtime.CredentialsExposed" &&
          !result.stderrHasSecret;
    if (!ok) failed++;
    console.log(
      `${ok ? "ok  " : "FAIL"} ${scenario}: ${JSON.stringify(result)}`,
    );
  }
  process.exit(failed ? 1 : 0);
}
