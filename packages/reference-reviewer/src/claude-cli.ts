import { spawn } from "node:child_process";
import {
  type ReferenceReviewerConfig,
  VERDICT_JSON_SCHEMA,
} from "@moriyoshi/seifert-core";
import { type ModelAnswer, type ModelBackend, onLambda } from "./backend.js";

/**
 * **TEST-ONLY.** A model backend that runs the local Claude Code CLI (`claude -p`), so the reviewer's
 * tests and a local `seifert reviewer eval` can use the real model without an API key (the CLI's
 * own sign-in). Never deployed: the aws platform refuses `backend: claude-cli`, the Lambda handler
 * does not import this module and this constructor refuses to run on Lambda, and every evaluation
 * record made with it is marked `testOnly` and never counts.
 *
 * Invocation: `spawn` with an argument array (no shell), the bundle on stdin (never in argv), no
 * tools, no session persistence, the user's own setup left out (`--safe-mode` disables CLAUDE.md,
 * skills, plugins, hooks and MCP servers while keeping the sign-in; `--setting-sources ""`,
 * `--strict-mcp-config` without `--mcp-config`, `--disable-slash-commands`), a scratch working
 * directory, a spending cap (`--max-budget-usd`), and the verdict's JSON schema
 * (`--json-schema`). `--bare` is not used: it reads only `ANTHROPIC_API_KEY`, never the OAuth
 * sign-in. The child is killed at the review's deadline.
 */
export interface ClaudeCliOptions {
  config: ReferenceReviewerConfig;
  /** The working directory: a scratch directory (under `.agents-workspace/tmp` in this repository). */
  cwd: string;
  /** The executable (`claude` on PATH by default). */
  command?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  /** Grace between SIGTERM and SIGKILL. */
  killGraceMs?: number;
}

const MAX_STDOUT = 4 * 1024 * 1024;

/** The CLI's arguments for one review (the system prompt and schema are arguments; the bundle is not). */
export function claudeCliArguments(
  config: ReferenceReviewerConfig,
  system: string,
): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(VERDICT_JSON_SCHEMA),
    "--system-prompt",
    system,
    "--tools",
    "",
    "--no-session-persistence",
    "--model",
    config.model,
    "--effort",
    config.effort,
    "--max-budget-usd",
    String(config.maxBudgetUsd ?? 0.5),
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--safe-mode",
    "--disable-slash-commands",
  ];
}

export function claudeCliBackend(options: ClaudeCliOptions): ModelBackend {
  const environment = options.environment ?? process.env;
  if (options.config.backend !== "claude-cli")
    throw new Error("claudeCliBackend serves backend claude-cli only");
  if (onLambda(environment) || onLambda(process.env))
    throw new Error(
      "the claude-cli backend is test-only and never runs on AWS Lambda",
    );
  const command = options.command ?? "claude";
  const grace = options.killGraceMs ?? 2000;
  return {
    id: "claude-cli",
    ask: (input) =>
      new Promise<ModelAnswer>((resolve) => {
        if (input.signal.aborted) {
          resolve({ ok: false, reason: "aborted before the CLI started" });
          return;
        }
        const child = spawn(
          command,
          claudeCliArguments(options.config, input.system),
          {
            cwd: options.cwd,
            env: environment as NodeJS.ProcessEnv,
            stdio: ["pipe", "pipe", "pipe"],
            shell: false,
          },
        );
        let stdout = "";
        let overflow = false;
        let killed = false;
        let settled = false;
        const finish = (answer: ModelAnswer) => {
          if (settled) return;
          settled = true;
          input.signal.removeEventListener("abort", kill);
          resolve(answer);
        };
        const kill = () => {
          killed = true;
          child.kill("SIGTERM");
          setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null)
              child.kill("SIGKILL");
          }, grace).unref();
        };
        input.signal.addEventListener("abort", kill, { once: true });
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          if (stdout.length + chunk.length > MAX_STDOUT) {
            overflow = true;
            kill();
          } else stdout += chunk;
        });
        // stderr is drained and dropped: it may echo the prompt.
        child.stderr.resume();
        child.on("error", () =>
          finish({ ok: false, reason: "the claude CLI could not be started" }),
        );
        child.on("close", (code) => {
          if (killed)
            return finish({
              ok: false,
              reason: overflow
                ? "the claude CLI printed too much"
                : "the claude CLI was stopped at the deadline",
            });
          finish(resultOf(stdout, code, options.config.model));
        });
        child.stdin.on("error", () => {});
        child.stdin.end(input.bundle);
      }),
  };
}

/** The CLI's `--output-format json` result as an answer (see the result shape in the tests). */
export function resultOf(
  stdout: string,
  code: number | null,
  model: string,
): ModelAnswer {
  let result: Record<string, unknown>;
  try {
    result = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      reason: `the claude CLI exited ${code} without a JSON result`,
    };
  }
  if (result === null || typeof result !== "object" || result.type !== "result")
    return { ok: false, reason: "the claude CLI's output is not a result" };
  if (result.is_error !== false || result.subtype !== "success")
    return {
      ok: false,
      reason: `the claude CLI failed (${typeof result.subtype === "string" ? result.subtype.slice(0, 60) : "error"})`,
    };
  if (code !== 0) return { ok: false, reason: `the claude CLI exited ${code}` };
  if (typeof result.safety_stops === "number" && result.safety_stops > 0)
    return { ok: false, reason: "the model declined to review (safety stop)" };
  let output = result.structured_output;
  if (output === undefined && typeof result.result === "string")
    try {
      output = JSON.parse(result.result);
    } catch {
      return { ok: false, reason: "the claude CLI's result is not JSON" };
    }
  if (output === undefined || output === null)
    return {
      ok: false,
      reason: "the claude CLI returned no structured output",
    };
  const usage = result.usage as
    | {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      }
    | undefined;
  return {
    ok: true,
    output,
    model,
    ...(usage
      ? {
          usage: {
            inputTokens:
              (usage.input_tokens ?? 0) +
              (usage.cache_read_input_tokens ?? 0) +
              (usage.cache_creation_input_tokens ?? 0),
            ...(usage.output_tokens !== undefined
              ? { outputTokens: usage.output_tokens }
              : {}),
          },
        }
      : {}),
  };
}
