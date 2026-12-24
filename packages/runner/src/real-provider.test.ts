import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runPlanJob } from "./job.js";
import {
  fingerprintKey,
  memoryArtifacts,
  planJob,
  STACK,
  scratchDir,
  sourceFrom,
} from "./test-support/harness.js";

/**
 * Opt-in: `SEIFERT_TEST_AWS_PROVIDER=<mirror> pnpm test` runs a plan job of a stack with two
 * credential slots through the runner itself (its per-slot IMDS endpoints, its config file and
 * Terraform environment, its redaction) against the real `terraform` (`SEIFERT_TERRAFORM`, else
 * `/opt/homebrew/bin/terraform`) and the real hashicorp/aws provider from a filesystem mirror (a
 * `TF_PLUGIN_CACHE_DIR` tree serves). No cloud: the configuration's `endpoints { sts }` names a
 * local fake STS, which records the SigV4 access key ID of each `GetCallerIdentity`. This is the
 * S8 verification of the multi-slot design, repeated on the runner's code
 * (`scripts/verify-imds-slots.mjs` is the stand-alone harness).
 */
const mirror = process.env.SEIFERT_TEST_AWS_PROVIDER;
const terraform =
  process.env.SEIFERT_TERRAFORM ?? "/opt/homebrew/bin/terraform";

function fakeSts(accounts: Record<string, string>) {
  const seen: string[] = [];
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const key =
        /Credential=([^/]+)\//.exec(request.headers.authorization ?? "")?.[1] ??
        "";
      seen.push(key);
      const account = accounts[key];
      if (!account || !body.includes("GetCallerIdentity")) {
        response
          .writeHead(403, { "content-type": "text/xml" })
          .end(
            "<ErrorResponse><Error><Type>Sender</Type><Code>InvalidClientTokenId</Code><Message>no</Message></Error><RequestId>0</RequestId></ErrorResponse>",
          );
        return;
      }
      response.writeHead(200, { "content-type": "text/xml" }).end(
        // The answer names the account only: the key itself would (rightly) trip the scanner.
        `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:sts::${account}:assumed-role/slot/approver</Arn><UserId>AROAEXAMPLE:approver</UserId><Account>${account}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>0</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
      );
    });
  });
  return { server, seen };
}

function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(command, args, { cwd, env });
    let output = "";
    child.stdout.on("data", (c) => {
      output += c;
    });
    child.stderr.on("data", (c) => {
      output += c;
    });
    child.on("close", (code) => resolve({ code, output }));
  });
}

describe.skipIf(!mirror)(
  "credential slots against the real AWS provider",
  () => {
    it("gives each provider alias its own slot's credentials through the runner's IMDS endpoints", async () => {
      const creds = (id: string) => ({
        accessKeyId: `ASIAREALSLOT${id.toUpperCase()}0000000`,
        secretAccessKey: `real-slot-${id}-secret-${"z".repeat(20)}`,
        sessionToken: `real-slot-${id}-session-token-${"t".repeat(20)}`,
        expiration: new Date(Date.now() + 3_600_000),
      });
      const sts = fakeSts({
        [creds("a").accessKeyId]: "111111111111",
        [creds("b").accessKeyId]: "222222222222",
      });
      await new Promise<void>((resolve) =>
        sts.server.listen(0, "127.0.0.1", resolve),
      );
      const port = (sts.server.address() as AddressInfo).port;
      // Short paths: go-plugin's socket lives in TMPDIR, and macOS caps socket paths at 104 bytes.
      const dir = await scratchDir("rp");
      try {
        const config = [
          "terraform {",
          '  required_providers { aws = { source = "hashicorp/aws" } }',
          "}",
          ...["", "a", "b"].map((alias) =>
            [
              'provider "aws" {',
              alias ? `  alias   = "${alias}"` : "",
              alias ? `  profile = "seifert-slot-${alias}"` : "",
              '  region  = "ap-northeast-1"',
              `  endpoints { sts = "http://127.0.0.1:${port}" }`,
              "}",
            ].join("\n"),
          ),
          'data "aws_caller_identity" "default" {}',
          'data "aws_caller_identity" "a" { provider = aws.a }',
          'data "aws_caller_identity" "b" { provider = aws.b }',
          'output "accounts" { value = [data.aws_caller_identity.default.account_id, data.aws_caller_identity.a.account_id, data.aws_caller_identity.b.account_id] }',
          "",
        ].join("\n");
        // The lock file for the mirror's provider, as a stack would commit it.
        const lockDir = join(dir, "lock");
        await mkdir(lockDir);
        await writeFile(join(lockDir, "main.tf"), config);
        await writeFile(
          join(dir, "rc"),
          `provider_installation {\n  filesystem_mirror {\n    path = ${JSON.stringify(mirror)}\n  }\n}\n`,
        );
        const init = await run(
          terraform,
          ["init", "-backend=false", "-input=false", "-no-color"],
          lockDir,
          {
            PATH: "/usr/bin:/bin",
            HOME: dir,
            TF_CLI_CONFIG_FILE: join(dir, "rc"),
            TF_DATA_DIR: join(dir, "ld"),
            CHECKPOINT_DISABLE: "1",
          },
        );
        expect(init.code, init.output).toBe(0);
        const lock = await readFile(
          join(lockDir, ".terraform.lock.hcl"),
          "utf8",
        );
        const artifacts = memoryArtifacts();
        const report = await runPlanJob(
          planJob({
            stack: {
              ...STACK,
              terraformVersion: ">= 1.15.0",
              credentials: {
                slots: [
                  { id: "a", accountId: "111111111111" },
                  { id: "b", accountId: "222222222222" },
                ],
              },
            },
          }),
          {
            terraform,
            providerMirror: mirror as string,
            workRoot: join(dir, "w"),
            inheritedEnv: process.env,
            now: Date.now,
            source: sourceFrom(async (dest) => {
              await writeFile(join(dest, ".terraform.lock.hcl"), lock);
              await writeFile(join(dest, "main.tf"), config);
            }),
            fetchPlanFile: async () => {
              throw new Error("not an apply");
            },
            credentials: {
              credentials: async () => {
                throw new Error(
                  "a stack with slots is not served the container endpoint",
                );
              },
            },
            slots: ["a", "b"].map((id) => ({
              id,
              provider: { credentials: async () => creds(id) },
            })),
            fingerprintKey: await fingerprintKey(),
            artifacts: artifacts.sink,
            unsafeAllowLocalBackend: true,
          },
        );
        const log = new TextDecoder().decode(
          artifacts.stored.find((a) => a.name === "terraform.log")?.body,
        );
        expect(report.issues, log).toEqual([]);
        expect(report.status).toBe("PLANNED");
        // The default provider follows AWS_PROFILE (the first slot); each alias its own profile.
        const keys = new Set(sts.seen);
        expect([...keys].sort()).toEqual(
          [creds("a").accessKeyId, creds("b").accessKeyId].sort(),
        );
        const plan = artifacts.stored.find((a) => a.name === "plan.json");
        const json = new TextDecoder().decode(plan?.body);
        expect(json).toContain('"111111111111","111111111111","222222222222"');
        // Nothing served reached the log or the plan JSON (the scanner would have failed the job).
        for (const id of ["a", "b"])
          for (const value of Object.values(creds(id)).filter(
            (v) => typeof v === "string",
          )) {
            expect(log).not.toContain(value);
            expect(json).not.toContain(value);
          }
      } finally {
        sts.server.close();
        await rm(dir, { recursive: true, force: true });
      }
    }, 300_000);
  },
);
