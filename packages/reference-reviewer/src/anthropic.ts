import Anthropic from "@anthropic-ai/sdk";
import {
  type AwsCredentials,
  signAwsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  type ReferenceReviewerConfig,
  VERDICT_JSON_SCHEMA,
} from "@moriyoshi/seifert-core";
import type { ModelAnswer, ModelBackend, ModelInput } from "./backend.js";

/** Non-streaming up to this `max_tokens`; streamed above it. */
export const STREAM_ABOVE_TOKENS = 16_000;
/** The server-side refusal fallback's beta for the `fallbacks: "default"` form. */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export interface AnthropicBackendOptions {
  /** A `reference` block with backend `anthropic` or `bedrock`. */
  config: ReferenceReviewerConfig;
  /** `anthropic`: the API key (read once, from Secrets Manager on AWS or the environment locally). */
  apiKey?: () => Promise<string>;
  /** `bedrock`: the region and the function role's credentials (SigV4, service `bedrock-mantle`). */
  bedrock?: {
    region: string;
    credentials: () => AwsCredentials | Promise<AwsCredentials>;
  };
  /** An origin for the Messages API (a loopback stub in tests, an emulator). */
  baseURL?: string;
  fetch?: typeof fetch;
  /** The SDK's own retries of 429, 5xx and connection errors, within the deadline (2 by default). */
  maxRetries?: number;
}

/**
 * The Claude Messages API through the official SDK: `claude-opus-5-5` (configurable), adaptive
 * thinking (Opus 5.5's only mode, so `thinking` is omitted), `output_config.effort` set
 * explicitly, structured output with the verdict's JSON schema, the system prompt cached
 * (`cache_control` on it, the bundle after it), no sampling parameters, no prefill, no tools.
 * `stop_reason` is checked before any content is read. Refusal fallbacks only when configured.
 *
 * On Bedrock the same client is pointed at `https://bedrock-mantle.<region>.api.aws/anthropic`
 * with every request SigV4-signed by `aws-signing` (service `bedrock-mantle`, the role's
 * credentials) instead of `@anthropic-ai/bedrock-sdk`, whose AWS SDK dependency tree the
 * deployment would otherwise ship (ARCHITECTURE.md, "The reference reviewer (S11b)").
 */
export function anthropicBackend(
  options: AnthropicBackendOptions,
): ModelBackend {
  const { config } = options;
  if (config.backend !== "anthropic" && config.backend !== "bedrock")
    throw new Error(
      `the SDK backend serves anthropic and bedrock, not ${config.backend}`,
    );
  if (config.backend === "bedrock" && !options.bedrock)
    throw new Error("the bedrock backend needs a region and credentials");
  if (config.backend === "anthropic" && !options.apiKey)
    throw new Error("the anthropic backend needs an API key");
  let client: Promise<Anthropic> | undefined;
  const clientOf = () => {
    client ??= (async () => {
      const baseFetch = options.fetch ?? fetch;
      if (config.backend === "bedrock") {
        const bedrock = options.bedrock as NonNullable<typeof options.bedrock>;
        return new Anthropic({
          // Not a credential: the signing fetch removes it and signs with SigV4.
          apiKey: "sigv4",
          baseURL:
            options.baseURL ??
            `https://bedrock-mantle.${bedrock.region}.api.aws/anthropic`,
          fetch: sigv4Fetch(bedrock, baseFetch),
          maxRetries: options.maxRetries ?? 2,
          openTelemetry: false,
        });
      }
      const apiKey = await (options.apiKey as () => Promise<string>)();
      return new Anthropic({
        apiKey,
        ...(options.baseURL ? { baseURL: options.baseURL } : {}),
        fetch: baseFetch,
        maxRetries: options.maxRetries ?? 2,
        openTelemetry: false,
      });
    })();
    return client;
  };
  return {
    id: config.backend,
    async ask(input: ModelInput): Promise<ModelAnswer> {
      const timeout = Math.max(1, input.deadline - Date.now());
      let message: Anthropic.Message | Anthropic.Beta.BetaMessage;
      try {
        const sdk = await clientOf();
        const params = {
          model: config.model,
          max_tokens: config.maxTokens,
          system: [
            {
              type: "text" as const,
              text: input.system,
              cache_control: { type: "ephemeral" as const },
            },
          ],
          messages: [
            {
              role: "user" as const,
              content: [{ type: "text" as const, text: input.bundle }],
            },
          ],
          output_config: {
            effort: config.effort,
            format: {
              type: "json_schema" as const,
              schema: VERDICT_JSON_SCHEMA as unknown as Record<string, unknown>,
            },
          },
        };
        const requestOptions = { signal: input.signal, timeout };
        // Above 16000 output tokens the answer is streamed and collected (`finalMessage`), as
        // the SDK expects for long non-interactive calls.
        const stream = config.maxTokens > STREAM_ABOVE_TOKENS;
        const beta = {
          ...params,
          betas: [FALLBACK_BETA],
          fallbacks: "default" as const,
        };
        message = config.fallbacks
          ? stream
            ? await sdk.beta.messages
                .stream(beta, requestOptions)
                .finalMessage()
            : await sdk.beta.messages.create(beta, requestOptions)
          : stream
            ? await sdk.messages.stream(params, requestOptions).finalMessage()
            : await sdk.messages.create(params, requestOptions);
      } catch (error) {
        return { ok: false, reason: errorReason(error) };
      }
      return answerOf(message, config.model);
    },
  };
}

/** The SDK's typed errors as a short reason (no message text: it may echo the request). */
export function errorReason(error: unknown): string {
  if (error instanceof Anthropic.APIUserAbortError)
    return "the call was aborted";
  if (error instanceof Anthropic.APIConnectionTimeoutError)
    return "the call timed out";
  if (error instanceof Anthropic.APIConnectionError)
    return "the model endpoint could not be reached";
  if (error instanceof Anthropic.RateLimitError)
    return "rate limited (429) beyond the SDK's retries";
  if (error instanceof Anthropic.AuthenticationError)
    return "the API key was refused (401)";
  if (error instanceof Anthropic.PermissionDeniedError)
    return "permission denied (403)";
  if (error instanceof Anthropic.BadRequestError)
    return "the request was refused (400)";
  if (error instanceof Anthropic.InternalServerError)
    return `the API failed (${error.status}) beyond the SDK's retries`;
  if (error instanceof Anthropic.APIError)
    return `API error ${error.status ?? "without a status"}`;
  return "the model call failed";
}

/** `stop_reason` first; then the one text block as JSON. */
export function answerOf(
  message: Anthropic.Message | Anthropic.Beta.BetaMessage,
  configured: string,
): ModelAnswer {
  if (message.stop_reason === "refusal") {
    const category = message.stop_details?.category ?? "uncategorized";
    return {
      ok: false,
      reason: `the model declined to review (refusal: ${category})`,
    };
  }
  if (message.stop_reason === "max_tokens")
    return { ok: false, reason: "the answer was cut off (max_tokens)" };
  if (message.stop_reason !== "end_turn")
    return {
      ok: false,
      reason: `unexpected stop_reason ${message.stop_reason}`,
    };
  const texts = (message.content as { type: string; text?: string }[]).filter(
    (block) => block.type === "text",
  );
  if (texts.length !== 1 || typeof texts[0]?.text !== "string")
    return { ok: false, reason: "the answer has no single text block" };
  let output: unknown;
  try {
    output = JSON.parse(texts[0].text);
  } catch {
    return { ok: false, reason: "the answer is not JSON" };
  }
  const iterations = (
    message.usage as { iterations?: { type?: string }[] | null }
  ).iterations;
  const fellBack =
    message.model !== configured ||
    (iterations ?? []).some((entry) => entry.type === "fallback_message");
  return {
    ok: true,
    output,
    model: message.model,
    ...(fellBack
      ? { note: `served by ${message.model} after ${configured} declined` }
      : {}),
    usage: {
      inputTokens:
        message.usage.input_tokens +
        (message.usage.cache_read_input_tokens ?? 0) +
        (message.usage.cache_creation_input_tokens ?? 0),
      outputTokens: message.usage.output_tokens,
    },
  };
}

/** A fetch that signs each request with SigV4 for `bedrock-mantle`, without the SDK's API key header. */
export function sigv4Fetch(
  bedrock: NonNullable<AnthropicBackendOptions["bedrock"]>,
  baseFetch: typeof fetch,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    headers.delete("x-api-key");
    headers.delete("authorization");
    const body = request.body ? await request.text() : undefined;
    const signed = await signAwsRequest({
      ...(await bedrock.credentials()),
      method: request.method,
      url: request.url,
      headers,
      ...(body !== undefined ? { body } : {}),
      service: "bedrock-mantle",
      region: bedrock.region,
    });
    return baseFetch(signed.url, {
      method: signed.method,
      headers: signed.headers,
      ...(body !== undefined ? { body } : {}),
      signal: init?.signal ?? request.signal,
    });
  }) as typeof fetch;
}
