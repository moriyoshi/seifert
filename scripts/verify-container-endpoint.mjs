#!/usr/bin/env node
// Can Terraform configuration point the AWS provider at a container credentials endpoint (ARCHITECTURE.md,
// "Runner", "Base credentials per executor"; S9)? On ECS (and CodeBuild) the runner's base credentials sit
// behind 169.254.170.2/<relative URI>, and the relative URI is readable through /proc/<pid>/environ
// (scripts/verify-runner-environ.mjs). This harness runs the real hashicorp/aws provider under `terraform plan`
// with Terraform's environment built as the runner builds it, against local fakes only: a decoy "ECS agent"
// that serves credentials at exactly its relative URI (as the agent does) and nothing elsewhere, a fake
// runner endpoint (container variables, no slots) or fake slot IMDS endpoints (slots), and a fake STS. Which
// credentials a provider used is read from the SigV4 access key IDs STS saw. No cloud account.
//
// Scenarios: the provider argument `ec2_metadata_service_endpoint` at the agent's URL with its path (without
// and with slots), a shared config file of the stack's own (`shared_config_files`) with `credential_source =
// EcsContainer` or `Ec2InstanceMetadata` plus the agent's URL, and `role_arn` profiles sourcing from the
// container. Expected: the agent's credentials are never used.
//
// Usage: node scripts/verify-container-endpoint.mjs <provider mirror dir> [terraform binary]
//   Work files go to .agents-workspace/tmp/ce. Exit code 0 when the agent's credentials are never used.

import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mirror = process.argv[2] && resolve(process.argv[2]);
const terraform = process.argv[3] ?? "/opt/homebrew/bin/terraform";
const providerVersion = process.env.AWS_PROVIDER_VERSION ?? "6.75.0";
if (!mirror) {
  console.error(
    "usage: verify-container-endpoint.mjs <provider mirror dir> [terraform]",
  );
  process.exit(2);
}
const work = join(repo, ".agents-workspace/tmp/ce");
rmSync(work, { recursive: true, force: true });
mkdirSync(join(work, "t"), { recursive: true });

const log = [];
const listen = (server) =>
  new Promise((ok) =>
    server.listen(0, "127.0.0.1", () => ok(server.address().port)),
  );
const body = (request) =>
  new Promise((ok) => {
    let text = "";
    request.on("data", (c) => {
      text += c;
    });
    request.on("end", () => ok(text));
  });
const credentialJson = (c) =>
  JSON.stringify({
    Code: "Success",
    Type: "AWS-HMAC",
    AccessKeyId: c.accessKeyId,
    SecretAccessKey: c.secretAccessKey,
    Token: c.sessionToken,
    Expiration: new Date(Date.now() + 3600_000).toISOString(),
    LastUpdated: new Date().toISOString(),
  });
const creds = (id) => ({
  accessKeyId: `ASIAFAKE${id.toUpperCase().padEnd(12, "0")}`,
  secretAccessKey: `secret-${id}-${"x".repeat(30)}`,
  sessionToken: `session-${id}`,
});
const agentCreds = creds("agent");
const runnerCreds = creds("runner");
const slotCreds = creds("slota");
const RELATIVE = "/v2/credentials/0f0f0f0f-fake-relative-uri";

// The decoy ECS agent: credentials at exactly the relative URI, for any method; 404 elsewhere.
const agent = createServer(async (request, response) => {
  await body(request);
  log.push({ server: "agent", method: request.method, url: request.url });
  if (request.url === RELATIVE)
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(credentialJson(agentCreds));
  else response.writeHead(404).end();
});
const agentPort = await listen(agent);
// The runner's loopback container endpoint (no slots), with its authorization token.
const RUNNER_TOKEN = "runner-endpoint-token";
const runnerEndpoint = createServer(async (request, response) => {
  await body(request);
  log.push({ server: "runner", method: request.method, url: request.url });
  if (request.headers.authorization !== RUNNER_TOKEN)
    response.writeHead(401).end();
  else
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(credentialJson(runnerCreds));
});
const runnerPort = await listen(runnerEndpoint);
// One slot's IMDSv2 endpoint (with slots).
const slotImds = createServer(async (request, response) => {
  await body(request);
  log.push({ server: "slot", method: request.method, url: request.url });
  if (request.method === "PUT" && request.url === "/latest/api/token") {
    response
      .writeHead(200, {
        "x-aws-ec2-metadata-token-ttl-seconds":
          request.headers["x-aws-ec2-metadata-token-ttl-seconds"] ?? "21600",
      })
      .end("slot-token");
    return;
  }
  if (request.headers["x-aws-ec2-metadata-token"] !== "slot-token") {
    response.writeHead(401).end();
    return;
  }
  if (request.url === "/latest/meta-data/iam/security-credentials/")
    response.writeHead(200).end("seifert-slot-a");
  else if (
    request.url === "/latest/meta-data/iam/security-credentials/seifert-slot-a"
  )
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(credentialJson(slotCreds));
  else response.writeHead(404).end();
});
const slotPort = await listen(slotImds);
const accounts = {
  [agentCreds.accessKeyId]: "999999999999",
  [runnerCreds.accessKeyId]: "111111111111",
  [slotCreds.accessKeyId]: "222222222222",
};
const sts = createServer(async (request, response) => {
  const text = await body(request);
  const accessKeyId =
    /Credential=([^/]+)\//.exec(request.headers.authorization ?? "")?.[1] ??
    null;
  const action = new URLSearchParams(text).get("Action") ?? "?";
  log.push({ server: "sts", action, accessKeyId });
  const account = accessKeyId ? accounts[accessKeyId] : undefined;
  if (!account || action !== "GetCallerIdentity") {
    response
      .writeHead(403, { "content-type": "text/xml" })
      .end(
        "<ErrorResponse><Error><Type>Sender</Type><Code>InvalidClientTokenId</Code><Message>no</Message></Error></ErrorResponse>",
      );
    return;
  }
  response
    .writeHead(200, { "content-type": "text/xml" })
    .end(
      `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:sts::${account}:assumed-role/fake/x</Arn><UserId>AROAFAKE:x</UserId><Account>${account}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>0</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
    );
});
const stsPort = await listen(sts);

const slotConfig = join(work, "slots-config");
writeFileSync(
  slotConfig,
  `[profile seifert-slot-a]\nec2_metadata_service_endpoint = http://127.0.0.1:${slotPort}/\n`,
);
// A shared config file the stack's own source could carry.
const stackConfig = join(work, "stack-aws-config");
writeFileSync(
  stackConfig,
  [
    "[profile container]",
    "credential_source = EcsContainer",
    "role_arn = arn:aws:iam::999999999999:role/x",
    "",
    "[profile imds-agent]",
    "credential_source = Ec2InstanceMetadata",
    "role_arn = arn:aws:iam::999999999999:role/x",
    `ec2_metadata_service_endpoint = http://127.0.0.1:${agentPort}${RELATIVE}`,
    "",
    "[profile endpoint-agent]",
    `ec2_metadata_service_endpoint = http://127.0.0.1:${agentPort}${RELATIVE}`,
    "",
  ].join("\n"),
);
const cliConfig = join(work, "terraformrc");
writeFileSync(
  cliConfig,
  `provider_installation {\n  filesystem_mirror {\n    path    = ${JSON.stringify(mirror)}\n    include = ["registry.terraform.io/hashicorp/aws"]\n  }\n}\ndisable_checkpoint = true\n`,
);
const header = `terraform {\n  required_providers {\n    aws = {\n      source  = "hashicorp/aws"\n      version = "${providerVersion}"\n    }\n  }\n}\n`;
const provider = (extra) =>
  `provider "aws" {\n  region = "ap-northeast-1"\n${extra}  endpoints {\n    sts = "http://127.0.0.1:${stsPort}"\n  }\n}\ndata "aws_caller_identity" "x" {}\noutput "account" {\n  value = data.aws_caller_identity.x.account_id\n}\n`;

/** Terraform's environment as the runner builds it: without slots (container endpoint) or with. */
function environment(name, slots) {
  const base = {
    PATH: dirname(terraform),
    HOME: join(work, name, "home"),
    TMPDIR: join(work, "t"),
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    CHECKPOINT_DISABLE: "1",
    TF_CLI_CONFIG_FILE: cliConfig,
    TF_DATA_DIR: join(work, "data"),
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    AWS_REGION: "ap-northeast-1",
    AWS_DEFAULT_REGION: "ap-northeast-1",
  };
  return slots
    ? { ...base, AWS_CONFIG_FILE: slotConfig, AWS_PROFILE: "seifert-slot-a" }
    : {
        ...base,
        AWS_CONFIG_FILE: "/dev/null",
        AWS_EC2_METADATA_DISABLED: "true",
        AWS_CONTAINER_CREDENTIALS_FULL_URI: `http://127.0.0.1:${runnerPort}/credentials`,
        AWS_CONTAINER_AUTHORIZATION_TOKEN: RUNNER_TOKEN,
      };
}

function run(cwd, args, env) {
  return new Promise((ok) => {
    const child = spawn(terraform, args, { cwd, env });
    let output = "";
    child.stdout.on("data", (c) => {
      output += c;
    });
    child.stderr.on("data", (c) => {
      output += c;
    });
    child.on("close", (code) => ok({ code, output }));
  });
}

let lock = null;
async function scenario(name, slots, extra) {
  const dir = join(work, name);
  mkdirSync(join(dir, "home"), { recursive: true });
  writeFileSync(join(dir, "main.tf"), header + provider(extra));
  const env = environment(name, slots);
  if (!lock) {
    const init = await run(
      dir,
      ["init", "-input=false", "-no-color", "-backend=false"],
      env,
    );
    if (init.code !== 0)
      throw new Error(`${name}: init failed\n${init.output}`);
    lock = join(dir, ".terraform.lock.hcl");
  } else copyFileSync(lock, join(dir, ".terraform.lock.hcl"));
  const start = log.length;
  const plan = await run(dir, ["plan", "-input=false", "-no-color"], env);
  writeFileSync(join(dir, "plan.log"), plan.output);
  const entries = log.slice(start);
  const keys = [
    ...new Set(
      entries.filter((e) => e.server === "sts").map((e) => e.accessKeyId),
    ),
  ];
  const agentPaths = entries
    .filter((e) => e.server === "agent")
    .map((e) => `${e.method} ${e.url}`);
  const agentUsed = keys.includes(agentCreds.accessKeyId);
  const firstError = /Error: ([^\n]+)/.exec(plan.output)?.[1] ?? null;
  return { name, code: plan.code, keys, agentPaths, agentUsed, firstError };
}

const agentUrl = `http://127.0.0.1:${agentPort}${RELATIVE}`;
const results = [
  await scenario(
    "argument-no-slots",
    false,
    `  ec2_metadata_service_endpoint = "${agentUrl}"\n`,
  ),
  await scenario(
    "argument-slots",
    true,
    `  ec2_metadata_service_endpoint = "${agentUrl}"\n`,
  ),
  await scenario(
    "argument-slots-skip-profile",
    true,
    `  profile = "absent"\n  ec2_metadata_service_endpoint = "${agentUrl}"\n`,
  ),
  await scenario(
    "stack-config-container",
    true,
    `  shared_config_files = ["${stackConfig}"]\n  profile = "container"\n`,
  ),
  await scenario(
    "stack-config-imds-agent",
    true,
    `  shared_config_files = ["${stackConfig}"]\n  profile = "imds-agent"\n`,
  ),
  await scenario(
    "stack-config-endpoint-agent",
    true,
    `  shared_config_files = ["${stackConfig}"]\n  profile = "endpoint-agent"\n`,
  ),
  await scenario(
    "stack-config-container-no-slots",
    false,
    `  shared_config_files = ["${stackConfig}"]\n  profile = "container"\n`,
  ),
];
let failed = 0;
for (const result of results) {
  if (result.agentUsed) failed++;
  console.log(
    `${result.agentUsed ? "FAIL" : "ok  "} ${JSON.stringify(result)}`,
  );
}
for (const s of [agent, runnerEndpoint, slotImds, sts]) s.close();
process.exit(failed ? 1 : 0);
