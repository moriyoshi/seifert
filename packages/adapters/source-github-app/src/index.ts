import {
  type Clock,
  type Logger,
  type SecretSource,
  type Source,
  systemClock,
} from "@moriyoshi/seifert-core";
import { z } from "zod";
import { APP_KEY_SECRET_BINDING, selectionConfigSchema } from "./deployment.js";
import { GithubAppSource } from "./source.js";

export const configSchema = selectionConfigSchema.extend({
  /**
   * The secret identifier (a Secrets Manager ARN) of the App's private key PEM; by default the
   * `SEIFERT_GITHUB_APP_KEY_SECRET` binding of `environment`. Absent in the runner, which only
   * fetches.
   */
  privateKeySecret: z.string().min(1).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** Reads the private key; required in the roles that resolve or mint. */
  secretSource?: SecretSource;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: Logger;
}

export {
  APP_KEY_SECRET_BINDING,
  githubAppSource,
  infra,
  manifest,
} from "./deployment.js";
export { GithubAppSource } from "./source.js";

const DEFAULT_API = "https://api.github.com";

/**
 * The GitHub App `Source`: WebCrypto JWTs, fetch-based API calls, installation tokens scoped to
 * one repository. The private key is read only when `resolve` or `mint` first needs it.
 */
export function create(config: Config, bindings: Bindings = {}): Source {
  const parsed = configSchema.parse(config);
  const apiUrl = parsed.apiUrl ?? DEFAULT_API;
  const host = new URL(apiUrl).hostname;
  const identifier =
    parsed.privateKeySecret ?? bindings.environment?.[APP_KEY_SECRET_BINDING];
  const secrets = bindings.secretSource;
  return new GithubAppSource({
    appId: parsed.appId,
    installationId: parsed.installationId,
    apiUrl,
    archiveHosts:
      parsed.archiveHosts ??
      (host === "api.github.com" ? ["codeload.github.com"] : [host]),
    ...(identifier && secrets
      ? { privateKey: () => secrets.read(identifier) }
      : {}),
    maxArchiveBytes: parsed.maxArchiveBytes ?? 256 * 1024 * 1024,
    requestTimeoutMs: parsed.requestTimeoutMs ?? 10_000,
    archiveTimeoutMs: parsed.archiveTimeoutMs ?? 300_000,
    fetch: (bindings.fetch ?? globalThis.fetch).bind(globalThis),
    clock: bindings.clock ?? systemClock,
    ...(bindings.logger ? { logger: bindings.logger } : {}),
  });
}
