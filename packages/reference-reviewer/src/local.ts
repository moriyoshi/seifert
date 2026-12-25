import type {
  ReferenceReviewerConfig,
  SeifertPublicJwk,
} from "@moriyoshi/seifert-core";
import { anthropicBackend } from "./anthropic.js";
import type { ModelBackend } from "./backend.js";
import type { VerdictKeyPair } from "./keys.js";
import { ReferenceReviewer, type ReviewLog } from "./review.js";

/**
 * A reference reviewer for local use (`seifert reviewer serve`, `seifert reviewer eval --local`):
 * `anthropic` with `ANTHROPIC_API_KEY` from the environment, `bedrock` with the environment's AWS
 * credentials, or the test-only `claude-cli` (its module is loaded only here, on demand).
 */
export async function localReviewer(options: {
  name: string;
  reference: ReferenceReviewerConfig;
  trust: { jwks?: { keys: readonly SeifertPublicJwk[] }; hmacKey?: Uint8Array };
  key: VerdictKeyPair;
  environment: Readonly<Record<string, string | undefined>>;
  /** `claude-cli`: the scratch working directory and the executable. */
  cliDirectory?: string;
  cliCommand?: string;
  fetch?: typeof fetch;
  log?: ReviewLog;
}): Promise<ReferenceReviewer> {
  const { reference, environment } = options;
  let backend: ModelBackend;
  if (reference.backend === "claude-cli") {
    if (!options.cliDirectory)
      throw new Error(
        "the claude-cli backend needs a scratch working directory",
      );
    const { claudeCliBackend } = await import("./claude-cli.js");
    backend = claudeCliBackend({
      config: reference,
      cwd: options.cliDirectory,
      ...(options.cliCommand ? { command: options.cliCommand } : {}),
      environment,
    });
  } else if (reference.backend === "anthropic") {
    const apiKey = environment.ANTHROPIC_API_KEY;
    if (!apiKey)
      throw new Error("set ANTHROPIC_API_KEY for the anthropic backend");
    backend = anthropicBackend({
      config: reference,
      apiKey: async () => apiKey,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  } else {
    const region = environment.AWS_REGION ?? environment.AWS_DEFAULT_REGION;
    if (!region) throw new Error("set AWS_REGION for the bedrock backend");
    backend = anthropicBackend({
      config: reference,
      bedrock: {
        region,
        credentials: () => ({
          accessKeyId: environment.AWS_ACCESS_KEY_ID ?? "",
          secretAccessKey: environment.AWS_SECRET_ACCESS_KEY ?? "",
          ...(environment.AWS_SESSION_TOKEN
            ? { sessionToken: environment.AWS_SESSION_TOKEN }
            : {}),
        }),
      },
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }
  return new ReferenceReviewer({
    name: options.name,
    trust: options.trust,
    backend,
    signer: options.key.signer,
    ...(options.log ? { log: options.log } : {}),
  });
}
