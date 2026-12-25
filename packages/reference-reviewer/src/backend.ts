import type { ReferenceBackend } from "@moriyoshi/seifert-core";

/** One model call: the byte-stable system prompt, then the bundle exactly as delivered. */
export interface ModelInput {
  system: string;
  /** The review bundle's JSON text, as Seifert sent it. */
  bundle: string;
  /** Aborted at the model's deadline (or on shutdown). */
  signal: AbortSignal;
  /** Epoch ms: the latest the answer is useful. */
  deadline: number;
}

/**
 * What a backend makes of the model's answer. `ok` carries the parsed JSON output only (never the
 * raw text, which is not logged); anything else is a short reason the reviewer abstains with.
 */
export type ModelAnswer =
  | {
      ok: true;
      output: unknown;
      /** The model that answered (differs from the configured one only after a fallback). */
      model: string;
      /** Something the verdict's rationale should say (a fallback that served the answer). */
      note?: string;
      usage?: { inputTokens?: number; outputTokens?: number };
    }
  | { ok: false; reason: string };

/** The model behind the reference reviewer (`anthropic`, `bedrock`, or the test-only `claude-cli`). */
export interface ModelBackend {
  readonly id: ReferenceBackend;
  ask(input: ModelInput): Promise<ModelAnswer>;
}

/** Whether this process is an AWS Lambda function (the test-only backend and the HTTP entry refuse it). */
export function onLambda(
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    environment.AWS_LAMBDA_FUNCTION_NAME !== undefined ||
    environment.AWS_EXECUTION_ENV?.startsWith("AWS_Lambda") === true
  );
}
