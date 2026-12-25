import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REFERENCE_SYSTEM_PROMPT,
  referenceReviewerSchema,
  VERDICT_JSON_SCHEMA,
} from "@moriyoshi/seifert-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  claudeCliArguments,
  claudeCliBackend,
  resultOf,
} from "./claude-cli.js";
import { ReferenceReviewer } from "./review.js";
import {
  APPROVE_TEXT,
  callback,
  seifertSide,
  verdictKey,
} from "./test-support/fixtures.js";

const REPOSITORY = resolve(fileURLToPath(import.meta.url), "../../../..");
const CONFIG = referenceReviewerSchema.parse({ backend: "claude-cli" });

/** The shape a real `claude -p --output-format json --json-schema ...` printed (2.1.352), trimmed. */
const success = (structured: unknown) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    api_error_status: null,
    num_turns: 2,
    result: JSON.stringify(structured),
    stop_reason: "tool_use",
    safety_stops: 0,
    total_cost_usd: 0.01,
    usage: {
      input_tokens: 2,
      cache_creation_input_tokens: 1158,
      cache_read_input_tokens: 0,
      output_tokens: 76,
    },
    structured_output: structured,
    terminal_reason: "completed",
  });

let scratch: string;
let fake: string;

/**
 * A fake `claude`: it records its argv and stdin, then behaves as `FAKE_CLAUDE_MODE` says.
 */
const FAKE = `#!/usr/bin/env node
import fs from "node:fs";
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv: process.argv.slice(2), stdin: input, cwd: process.cwd() }));
  const mode = process.env.FAKE_CLAUDE_MODE;
  if (mode === "hang") { setInterval(() => {}, 1000); process.on("SIGTERM", () => {}); return; }
  if (mode === "crash") { process.stdout.write("Error: something"); process.exit(3); }
  if (mode === "budget") { process.stdout.write(JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true })); process.exit(1); }
  process.stdout.write(process.env.FAKE_CLAUDE_OUTPUT);
});
`;

beforeAll(async () => {
  const base = join(REPOSITORY, ".agents-workspace/tmp");
  await mkdir(base, { recursive: true });
  scratch = await mkdtemp(join(base, "claude-cli-test-"));
  fake = join(scratch, "claude");
  await writeFile(fake, FAKE);
  await chmod(fake, 0o755);
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function run(
  mode: string,
  output = "",
  options: { expSec?: number } = {},
) {
  const seifert = await seifertSide();
  const { key, keys } = await verdictKey();
  const receiver = callback(keys);
  const log = join(scratch, `log-${crypto.randomUUID()}.json`);
  const reviewer = new ReferenceReviewer({
    name: "planreview",
    trust: { jwks: seifert.jwks },
    backend: claudeCliBackend({
      config: CONFIG,
      cwd: scratch,
      command: fake,
      killGraceMs: 200,
      environment: {
        PATH: process.env.PATH,
        FAKE_CLAUDE_MODE: mode,
        FAKE_CLAUDE_OUTPUT: output,
        FAKE_CLAUDE_LOG: log,
      },
    }),
    signer: key.signer,
    fetch: receiver.fetch,
  });
  const request = await seifert.request(
    options.expSec
      ? { exp: Math.floor(Date.now() / 1000) + options.expSec }
      : {},
  );
  const accepted = await reviewer.accept(request.body);
  if (!accepted.ok) throw new Error(accepted.reason);
  const result = await accepted.run();
  return {
    request,
    result,
    outcome: await receiver.outcome(request.claims),
    log: JSON.parse(await readFile(log, "utf8")) as {
      argv: string[];
      stdin: string;
      cwd: string;
    },
  };
}

describe("the claude-cli backend (test-only)", () => {
  it("passes the bundle on stdin only and takes the structured output", async () => {
    const { log, outcome, request } = await run(
      "ok",
      success(JSON.parse(APPROVE_TEXT)),
    );
    expect(outcome.verdict.decision).toBe("approve");
    expect(log.stdin).toBe(request.bundle);
    expect(log.argv.some((arg) => arg.includes(request.bundle))).toBe(false);
    expect(log.argv).toEqual(
      claudeCliArguments(CONFIG, REFERENCE_SYSTEM_PROMPT),
    );
    expect(log.argv).toEqual(
      expect.arrayContaining([
        "-p",
        "--safe-mode",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--disable-slash-commands",
      ]),
    );
    const at = (flag: string) => log.argv[log.argv.indexOf(flag) + 1];
    expect(at("--tools")).toBe("");
    expect(at("--setting-sources")).toBe("");
    expect(at("--model")).toBe("claude-opus-5-5");
    expect(at("--effort")).toBe("high");
    expect(at("--max-budget-usd")).toBe("0.5");
    expect(JSON.parse(at("--json-schema") as string)).toEqual(
      VERDICT_JSON_SCHEMA,
    );
    expect(log.argv).not.toContain("--bare");
    expect(log.argv).not.toContain("--mcp-config");
    expect(
      await import("node:fs/promises").then((fs) => fs.realpath(log.cwd)),
    ).toBe(await import("node:fs/promises").then((fs) => fs.realpath(scratch)));
  });

  it.each([
    ["a crash", "crash", "", /exited 3 without a JSON result/],
    ["an exceeded budget", "budget", "", /error_max_budget_usd/],
    ["output that is not JSON", "ok", "not json", /without a JSON result/],
    [
      "a verdict out of schema",
      "ok",
      success({ decision: "maybe", risk: "low", rationale: "x", findings: [] }),
      /out of schema/,
    ],
    [
      "a safety stop",
      "ok",
      JSON.stringify({ ...JSON.parse(success({})), safety_stops: 1 }),
      /safety stop/,
    ],
  ])("abstains on %s", async (_name, mode, output, reason) => {
    const { outcome, result } = await run(mode, output);
    expect(result.reason).toMatch(reason);
    expect(outcome.verdict.decision).toBe("abstain");
  });

  it("kills the child at the review's deadline", async () => {
    const started = Date.now();
    const { result } = await run("hang", "", { expSec: 16 });
    expect(result.reason).toMatch(/deadline/);
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it("reads the result shape", () => {
    expect(resultOf(success(JSON.parse(APPROVE_TEXT)), 0, "m")).toMatchObject({
      ok: true,
      usage: { inputTokens: 1160, outputTokens: 76 },
    });
    expect(
      resultOf(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: APPROVE_TEXT,
        }),
        0,
        "m",
      ),
    ).toMatchObject({ ok: true, output: { decision: "approve" } });
  });

  it("never runs on Lambda", () => {
    expect(() =>
      claudeCliBackend({
        config: CONFIG,
        cwd: scratch,
        environment: { AWS_LAMBDA_FUNCTION_NAME: "f" },
      }),
    ).toThrow(/test-only/);
  });
});

/**
 * Opt-in: one real review through the local Claude Code CLI (its own sign-in, real cost, about
 * $0.05 to $0.20). `SEIFERT_TEST_CLAUDE_CLI=1`; `SEIFERT_CLAUDE_CLI` names the executable
 * (`claude` on PATH by default).
 */
describe.skipIf(process.env.SEIFERT_TEST_CLAUDE_CLI !== "1")(
  "the claude-cli backend against the real CLI",
  () => {
    it("reviews a benign bundle and delivers a signed, schema-valid verdict", async () => {
      const seifert = await seifertSide();
      const { key, keys } = await verdictKey();
      const receiver = callback(keys);
      const reviewer = new ReferenceReviewer({
        name: "planreview",
        trust: { jwks: seifert.jwks },
        backend: claudeCliBackend({
          config: CONFIG,
          cwd: scratch,
          command: process.env.SEIFERT_CLAUDE_CLI ?? "claude",
        }),
        signer: key.signer,
        fetch: receiver.fetch,
      });
      const request = await seifert.request();
      const accepted = await reviewer.accept(request.body);
      if (!accepted.ok) throw new Error(accepted.reason);
      const result = await accepted.run();
      const outcome = await receiver.outcome(request.claims);
      // A schema-valid verdict signed for this attempt (the model's own judgement may vary).
      expect(outcome.abstain?.reason ?? "reviewer").toBe("reviewer");
      expect(result.reason).toBeUndefined();
      expect(["approve", "reject", "abstain"]).toContain(
        outcome.verdict.decision,
      );
    }, 300_000);
  },
);
