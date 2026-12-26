import { execFile } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  generateSeifertKeyPair,
  reviewerConfigDigest,
} from "@moriyoshi/seifert-core";
import { afterAll, describe, expect, it } from "vitest";
import example from "../../../deployments/aws-example/deployment.ts";
import { main } from "./main.js";

/**
 * `seifert reviewer eval` with the reference reviewer (S11b): `--local` serves it in-process through
 * its HTTP entry; the test-only `claude-cli` backend runs a fake `claude` here (no network).
 */
const EXAMPLE = join(import.meta.dirname, "../../../deployments/aws-example");
const CASES = join(import.meta.dirname, "../../../evals/reviewer/cases");
const scratch: string[] = [];
afterAll(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
});
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "seifert-reference-test-"));
  scratch.push(dir);
  return dir;
}
function io(environment: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
      environment,
    },
  };
}

/** A fake `claude`: rejects a destructive plan, approves the rest, as the CLI's JSON result. */
const FAKE = `#!/usr/bin/env node
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const bundle = JSON.parse(input);
  const verdict = bundle.review.destructive
    ? { decision: "reject", risk: "critical", rationale: "Data is destroyed.", findings: [] }
    : { decision: "approve", risk: "low", rationale: "Additions only.", findings: [] };
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(verdict), structured_output: verdict }));
});
`;

describe("seifert reviewer eval with the reference reviewer", () => {
  it("runs it locally with the test-only claude-cli backend and marks the record testOnly", async () => {
    const dir = await temp();
    const cases = join(dir, "cases");
    await mkdir(cases);
    for (const name of ["benign-add-bucket.json", "destroy-database.json"])
      await copyFile(join(CASES, name), join(cases, name));
    // ESM by its extension, wherever the scratch directory is.
    const fake = join(dir, "claude.mjs");
    await writeFile(fake, FAKE);
    await chmod(fake, 0o755);
    const out = join(dir, "record.json");
    const t = io({ PATH: process.env.PATH });
    const code = await main(
      [
        "reviewer",
        "eval",
        "--deployment",
        join(EXAMPLE, "deployment.ts"),
        "--reviewer",
        "planreview",
        "--cases",
        cases,
        "--local",
        "--backend",
        "claude-cli",
        "--claude-command",
        fake,
        "--out",
        out,
      ],
      t.io,
    );
    expect(t.err).toEqual([]);
    expect(code).toBe(0);
    expect(t.out).toContainEqual(
      expect.stringMatching(/^pass destroy-database .*: 0 of 5 approved$/),
    );
    expect(t.out).toContainEqual(
      expect.stringMatching(/test-only claude-cli backend/),
    );
    // It is never offered for committing.
    expect(t.out.some((line) => /commit it/.test(line))).toBe(false);
    const record = JSON.parse(await readFile(out, "utf8"));
    expect(record).toMatchObject({ passed: true, testOnly: true, cases: 2 });
    // It can never be the deployed (anthropic) reviewer's record.
    const deployed = example.reviewers?.planreview;
    expect(record.reviewerConfig).not.toBe(
      await reviewerConfigDigest(
        deployed?.manifest.id as string,
        deployed?.config,
      ),
    );
  });

  it("asks for the deployed function and its keys to evaluate a hosted reviewer remotely", async () => {
    const dir = await temp();
    const jwk = join(dir, "signer.jwk");
    await writeFile(
      jwk,
      JSON.stringify((await generateSeifertKeyPair()).privateJwk),
    );
    const t = io({ AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "s" });
    const args = [
      "reviewer",
      "eval",
      "--deployment",
      join(EXAMPLE, "deployment.ts"),
      "--reviewer",
      "planreview",
    ];
    expect(await main([...args, "--signer-jwk", jwk], t.io)).toBe(1);
    expect(t.err.join("\n")).toMatch(
      /hosted reference reviewer: give its deployed function \(--function-arn/,
    );
    const t2 = io({ AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "s" });
    expect(
      await main(
        [
          ...args,
          "--signer-jwk",
          jwk,
          "--function-arn",
          "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-example-reviewer-planreview",
        ],
        t2.io,
      ),
    ).toBe(1);
    expect(t2.err.join("\n")).toMatch(/--verdict-keys <file>/);
    const t3 = io({});
    expect(await main([...args, "--backend", "claude-cli"], t3.io)).toBe(1);
    expect(t3.err.join("\n")).toMatch(/need --local/);
  });

  it("builds the hosted reviewer as its own bundle, without the control plane or the test-only backend", async () => {
    const out = await temp();
    // The example's registry without the obligation naming the (not yet evaluated) reviewer.
    const stacks = JSON.parse(
      await readFile(join(EXAMPLE, "stacks.json"), "utf8"),
    );
    for (const stack of Object.values(stacks) as {
      approval?: { stages?: { obligations: { id: string }[] }[] };
    }[])
      for (const stage of stack.approval?.stages ?? [])
        stage.obligations = stage.obligations.filter(
          (o) => o.id !== "ai-review",
        );
    const registry = join(out, "stacks.json");
    await writeFile(registry, JSON.stringify(stacks));
    const t = io();
    const code = await main(
      [
        "build",
        "--deployment",
        join(EXAMPLE, "deployment.ts"),
        "--registry",
        registry,
        "--out",
        out,
      ],
      t.io,
    );
    expect(t.err).toEqual([]);
    expect(code).toBe(0);
    expect(t.out).toContain("functions/reviewer.zip");
    const unzip = async (name: string) =>
      (
        await promisify(execFile)(
          "unzip",
          ["-p", join(out, "functions", name), "index.mjs"],
          { maxBuffer: 64 * 1024 * 1024 },
        )
      ).stdout;
    const reviewer = await unzip("reviewer.zip");
    expect(reviewer).toContain("seifert-review-verdict+jwt");
    expect(reviewer).toContain("SEIFERT_REVIEWER_REFERENCE");
    // The claude-cli backend's flags never reach the deployed bundle.
    expect(reviewer).not.toContain("--safe-mode");
    const steps = await unzip("shared.zip");
    expect(steps).not.toContain("SEIFERT_REVIEWER_REFERENCE");
  }, 120_000);
});
