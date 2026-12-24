#!/usr/bin/env node
// Verification of the multi-slot credential mechanism (ARCHITECTURE.md, "Runner", "Several credential
// slots"; S8 Step 0). It runs the real hashicorp/aws provider under `terraform plan` against local fakes
// only: one IMDSv2 server per slot, each serving its own fake credentials, a decoy container-credentials
// endpoint, and a fake STS reached through the provider's `endpoints { sts }` override. Which credentials
// each provider alias used is read from the SigV4 access key IDs in the fake STS's request log.
//
// No cloud account is touched. The provider comes from a local filesystem mirror (a plugin cache).
//
// Usage: node scripts/verify-imds-slots.mjs <provider mirror dir> [terraform binary]
//   The mirror holds registry.terraform.io/hashicorp/aws/<version>/<os_arch>/ (TF_PLUGIN_CACHE_DIR layout).
//   Work files go to .agents-workspace/tmp/iv. Exit code 0 when every check holds.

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
    "usage: verify-imds-slots.mjs <provider mirror dir> [terraform]",
  );
  process.exit(2);
}
const work = join(repo, ".agents-workspace/tmp/iv");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

const log = [];
const listen = (server) =>
  new Promise((ok) =>
    server.listen(0, "127.0.0.1", () => ok(server.address().port)),
  );
const body = (request) =>
  new Promise((ok) => {
    let text = "";
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", () => ok(text));
  });

/** A fake IMDSv2 endpoint for one slot: token by PUT, credentials by GET with the token. */
async function fakeImds(name, credentials) {
  const token = `imds-token-${name}`;
  const server = createServer(async (request, response) => {
    await body(request);
    log.push({
      server: `imds-${name}`,
      method: request.method,
      url: request.url,
      token: request.headers["x-aws-ec2-metadata-token"] ?? null,
    });
    if (request.method === "PUT" && request.url === "/latest/api/token") {
      if (!request.headers["x-aws-ec2-metadata-token-ttl-seconds"]) {
        response.writeHead(400).end();
        return;
      }
      response
        .writeHead(200, {
          "content-type": "text/plain",
          "x-aws-ec2-metadata-token-ttl-seconds":
            request.headers["x-aws-ec2-metadata-token-ttl-seconds"],
        })
        .end(token);
      return;
    }
    if (request.headers["x-aws-ec2-metadata-token"] !== token) {
      response.writeHead(401).end();
      return;
    }
    const role = `slot-${name}`;
    if (request.url === "/latest/meta-data/iam/security-credentials/") {
      response.writeHead(200, { "content-type": "text/plain" }).end(role);
      return;
    }
    if (request.url === `/latest/meta-data/iam/security-credentials/${role}`) {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          Code: "Success",
          LastUpdated: new Date().toISOString(),
          Type: "AWS-HMAC",
          AccessKeyId: credentials.accessKeyId,
          SecretAccessKey: credentials.secretAccessKey,
          Token: credentials.sessionToken,
          Expiration: new Date(Date.now() + 3600_000).toISOString(),
        }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  return { name, server, port: await listen(server) };
}

/** A decoy container-credentials endpoint: anything it serves must never be used. */
async function fakeContainer(credentials) {
  const server = createServer(async (request, response) => {
    await body(request);
    log.push({ server: "container", method: request.method, url: request.url });
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        AccessKeyId: credentials.accessKeyId,
        SecretAccessKey: credentials.secretAccessKey,
        Token: credentials.sessionToken,
        Expiration: new Date(Date.now() + 3600_000).toISOString(),
      }),
    );
  });
  return { server, port: await listen(server) };
}

/** A fake STS: answers GetCallerIdentity for the access key ID in the SigV4 Authorization header. */
async function fakeSts(accounts) {
  const server = createServer(async (request, response) => {
    const text = await body(request);
    const auth = request.headers.authorization ?? "";
    const accessKeyId = /Credential=([^/]+)\//.exec(auth)?.[1] ?? null;
    const action =
      new URLSearchParams(text).get("Action") ??
      request.headers["x-amz-target"] ??
      "?";
    log.push({ server: "sts", method: request.method, action, accessKeyId });
    const account = accessKeyId ? accounts[accessKeyId] : undefined;
    if (!account || action !== "GetCallerIdentity") {
      response
        .writeHead(403, { "content-type": "text/xml" })
        .end(
          '<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>InvalidClientTokenId</Code><Message>unknown key</Message></Error><RequestId>0</RequestId></ErrorResponse>',
        );
      return;
    }
    response
      .writeHead(200, { "content-type": "text/xml" })
      .end(
        `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:sts::${account}:assumed-role/fake/${accessKeyId}</Arn><UserId>AROAFAKE:${accessKeyId}</UserId><Account>${account}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>00000000-0000-0000-0000-000000000000</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
      );
  });
  return { server, port: await listen(server) };
}

const creds = (id) => ({
  accessKeyId: `ASIAFAKESLOT${id.toUpperCase()}00000`,
  secretAccessKey: `secret-${id}-${"x".repeat(30)}`,
  sessionToken: `session-${id}`,
});
const slotA = creds("a");
const slotB = creds("b");
const decoy = creds("decoy");
const staticDecoy = creds("static");
const accounts = {
  [slotA.accessKeyId]: "111111111111",
  [slotB.accessKeyId]: "222222222222",
  [decoy.accessKeyId]: "999999999999",
  [staticDecoy.accessKeyId]: "888888888888",
};

const imdsA = await fakeImds("a", slotA);
const imdsB = await fakeImds("b", slotB);
const container = await fakeContainer(decoy);
const sts = await fakeSts(accounts);

const configFile = join(work, "aws-config");
writeFileSync(
  configFile,
  [
    "[profile seifert-slot-a]",
    `ec2_metadata_service_endpoint = http://127.0.0.1:${imdsA.port}/`,
    "",
    "[profile seifert-slot-b]",
    `ec2_metadata_service_endpoint = http://127.0.0.1:${imdsB.port}/`,
    "",
  ].join("\n"),
);
const decoyCredentialsFile = join(work, "decoy-credentials");
writeFileSync(
  decoyCredentialsFile,
  [
    "[seifert-slot-b]",
    `aws_access_key_id = ${staticDecoy.accessKeyId}`,
    `aws_secret_access_key = ${staticDecoy.secretAccessKey}`,
    "",
  ].join("\n"),
);
const cliConfig = join(work, "terraformrc");
writeFileSync(
  cliConfig,
  `provider_installation {\n  filesystem_mirror {\n    path    = ${JSON.stringify(mirror)}\n    include = ["registry.terraform.io/hashicorp/aws"]\n  }\n}\ndisable_checkpoint = true\n`,
);

const provider = (alias, extra = "") =>
  `provider "aws" {\n${alias ? `  alias = "${alias}"\n` : ""}  region = "ap-northeast-1"\n${extra}  endpoints {\n    sts = "http://127.0.0.1:${sts.port}"\n  }\n}\n`;
const identity = (name, alias) =>
  `data "aws_caller_identity" "${name}" {\n${alias ? `  provider = aws.${alias}\n` : ""}}\noutput "${name}" {\n  value = data.aws_caller_identity.${name}.account_id\n}\n`;
const header = `terraform {\n  required_providers {\n    aws = {\n      source  = "hashicorp/aws"\n      version = "${providerVersion}"\n    }\n  }\n}\n`;

/** Terraform's environment, built from nothing (as the runner does). */
function environment(name, overrides) {
  return {
    PATH: dirname(terraform),
    HOME: join(work, name, "home"),
    // Short: go-plugin's unix socket lives here, and macOS caps socket paths at 104 bytes.
    TMPDIR: join(work, "t"),
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    CHECKPOINT_DISABLE: "1",
    TF_CLI_CONFIG_FILE: cliConfig,
    // One data directory for every scenario: the provider binary is installed and started from one place.
    TF_DATA_DIR: join(work, "data"),
    AWS_CONFIG_FILE: configFile,
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    AWS_PROFILE: "seifert-slot-a",
    AWS_REGION: "ap-northeast-1",
    AWS_DEFAULT_REGION: "ap-northeast-1",
    ...overrides,
  };
}

function run(cwd, args, env) {
  return new Promise((ok) => {
    const child = spawn(terraform, args, {
      cwd,
      env: Object.fromEntries(
        Object.entries(env).filter(([, v]) => v !== undefined),
      ),
    });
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

let initialized = null;
async function scenario(name, source, overrides = {}) {
  const dir = join(work, name);
  for (const sub of ["home"]) mkdirSync(join(dir, sub), { recursive: true });
  mkdirSync(join(work, "t"), { recursive: true });
  writeFileSync(join(dir, "main.tf"), header + source);
  const env = environment(name, overrides);
  if (!initialized) {
    const init = await run(
      dir,
      ["init", "-input=false", "-no-color", "-backend=false"],
      env,
    );
    if (init.code !== 0)
      throw new Error(`${name}: init failed\n${init.output}`);
    initialized = join(dir, ".terraform.lock.hcl");
  } else copyFileSync(initialized, join(dir, ".terraform.lock.hcl"));
  const start = log.length;
  const plan = await run(
    dir,
    ["plan", "-input=false", "-no-color", "-refresh=true"],
    env,
  );
  const entries = log.slice(start);
  const keys = [
    ...new Set(
      entries.filter((e) => e.server === "sts").map((e) => e.accessKeyId),
    ),
  ];
  const servers = [...new Set(entries.map((e) => e.server))];
  const outputs = Object.fromEntries(
    [...plan.output.matchAll(/^\s*\+ (\w+)\s+= "(\d{12})"/gm)].map((m) => [
      m[1],
      m[2],
    ]),
  );
  writeFileSync(join(dir, "plan.log"), plan.output);
  return {
    name,
    code: plan.code,
    keys,
    servers,
    outputs,
    output: plan.output,
    entries,
  };
}

const results = [];
const check = (label, ok, detail) => {
  results.push({ label, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
};
const errorLine = (output) =>
  output
    .split("\n")
    .filter((l) => /Error|error/.test(l))
    .slice(0, 3)
    .join(" | ")
    .replace(/\s+/g, " ")
    .slice(0, 400);

try {
  // (a) Each alias's profile selects its own IMDS endpoint; the default provider follows AWS_PROFILE.
  const a = await scenario(
    "a-profiles",
    provider(null) +
      provider("a", '  profile = "seifert-slot-a"\n') +
      provider("b", '  profile = "seifert-slot-b"\n') +
      identity("default_identity", null) +
      identity("a_identity", "a") +
      identity("b_identity", "b"),
  );
  check(
    "(a) per-alias profile endpoints",
    a.code === 0 &&
      a.outputs.a_identity === "111111111111" &&
      a.outputs.b_identity === "222222222222" &&
      a.outputs.default_identity === "111111111111" &&
      a.keys.length === 2 &&
      a.keys.includes(slotA.accessKeyId) &&
      a.keys.includes(slotB.accessKeyId) &&
      !a.servers.includes("container"),
    `exit ${a.code}, outputs ${JSON.stringify(a.outputs)}, STS keys ${JSON.stringify(a.keys)}, servers ${JSON.stringify(a.servers)}`,
  );

  // (b) A profile missing from the config file fails closed.
  const b = await scenario(
    "b-missing-profile",
    provider("c", '  profile = "seifert-slot-c"\n') +
      identity("c_identity", "c"),
  );
  check(
    "(b) missing profile fails closed",
    b.code !== 0 && b.keys.length === 0,
    `exit ${b.code}, STS keys ${JSON.stringify(b.keys)}, servers ${JSON.stringify(b.servers)}, ${errorLine(b.output)}`,
  );

  // (b') The default provider with AWS_PROFILE naming a missing profile fails closed too.
  const b2 = await scenario(
    "b-missing-default",
    provider(null) + identity("d_identity", null),
    {
      AWS_PROFILE: "seifert-slot-z",
    },
  );
  check(
    "(b') missing AWS_PROFILE profile fails closed",
    b2.code !== 0 && b2.keys.length === 0,
    `exit ${b2.code}, STS keys ${JSON.stringify(b2.keys)}, servers ${JSON.stringify(b2.servers)}, ${errorLine(b2.output)}`,
  );

  // (c) skip_metadata_api_check on an alias fails closed rather than finding other credentials.
  const c = await scenario(
    "c-skip-metadata",
    provider(
      "b",
      '  profile = "seifert-slot-b"\n  skip_metadata_api_check = true\n',
    ) + identity("b_identity", "b"),
  );
  check(
    "(c) skip_metadata_api_check fails closed",
    c.code !== 0 && c.keys.length === 0 && !c.servers.includes("imds-b"),
    `exit ${c.code}, STS keys ${JSON.stringify(c.keys)}, servers ${JSON.stringify(c.servers)}, ${errorLine(c.output)}`,
  );

  // (d) Controls: why the container variables must be absent and the shared credentials file /dev/null.
  const d1 = await scenario(
    "d-container-set",
    provider("b", '  profile = "seifert-slot-b"\n') +
      identity("b_identity", "b"),
    {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: `http://127.0.0.1:${container.port}/creds`,
      AWS_CONTAINER_AUTHORIZATION_TOKEN: "decoy",
    },
  );
  check(
    "(d1) control: container variables take precedence over a profile's IMDS endpoint",
    d1.code === 0 && d1.keys.length === 1 && d1.keys[0] === decoy.accessKeyId,
    `exit ${d1.code}, STS keys ${JSON.stringify(d1.keys)}, servers ${JSON.stringify(d1.servers)}`,
  );
  const d2 = await scenario(
    "d-shared-credentials",
    provider("b", '  profile = "seifert-slot-b"\n') +
      identity("b_identity", "b"),
    { AWS_SHARED_CREDENTIALS_FILE: decoyCredentialsFile },
  );
  check(
    "(d2) control: a shared credentials file's static keys take precedence",
    d2.code === 0 &&
      d2.keys.length === 1 &&
      d2.keys[0] === staticDecoy.accessKeyId,
    `exit ${d2.code}, STS keys ${JSON.stringify(d2.keys)}, servers ${JSON.stringify(d2.servers)}`,
  );
  const d3 = await scenario(
    "d-metadata-disabled",
    provider("b", '  profile = "seifert-slot-b"\n') +
      identity("b_identity", "b"),
    { AWS_EC2_METADATA_DISABLED: "true" },
  );
  check(
    "(d3) control: AWS_EC2_METADATA_DISABLED=true disables the slot endpoints (fails closed)",
    d3.code !== 0 && d3.keys.length === 0,
    `exit ${d3.code}, STS keys ${JSON.stringify(d3.keys)}, servers ${JSON.stringify(d3.servers)}, ${errorLine(d3.output)}`,
  );

  // (e) The provider's own ec2_metadata_service_endpoint argument, and what wins when both are set.
  const e1 = await scenario(
    "e-provider-argument",
    provider(
      "b",
      `  ec2_metadata_service_endpoint = "http://127.0.0.1:${imdsB.port}/"\n`,
    ) + identity("b_identity", "b"),
    { AWS_PROFILE: undefined, AWS_CONFIG_FILE: "/dev/null" },
  );
  check(
    "(e1) the provider argument selects an endpoint without a profile",
    e1.code === 0 && e1.keys.length === 1 && e1.keys[0] === slotB.accessKeyId,
    `exit ${e1.code}, STS keys ${JSON.stringify(e1.keys)}, servers ${JSON.stringify(e1.servers)}`,
  );
  const e2 = await scenario(
    "e-argument-overrides-profile",
    provider(
      "b",
      `  profile = "seifert-slot-b"\n  ec2_metadata_service_endpoint = "http://127.0.0.1:${imdsA.port}/"\n`,
    ) + identity("b_identity", "b"),
  );
  check(
    "(e2) observation: with both, which endpoint wins",
    e2.code === 0,
    `exit ${e2.code}, STS keys ${JSON.stringify(e2.keys)} (${e2.keys[0] === slotA.accessKeyId ? "the argument wins" : e2.keys[0] === slotB.accessKeyId ? "the profile wins" : "neither"})`,
  );
} finally {
  for (const s of [imdsA, imdsB, container, sts]) s.server.close();
}
writeFileSync(
  join(work, "results.json"),
  JSON.stringify({ providerVersion, results, log }, null, 2),
);
const failed = results.filter((r) => !r.ok);
console.log(
  `${results.length - failed.length} of ${results.length} checks hold; log in ${work}`,
);
process.exit(failed.length === 0 ? 0 : 1);
