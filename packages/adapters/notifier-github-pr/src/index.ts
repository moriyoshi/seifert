import {
  type Clock,
  type Logger,
  type Notifier,
  type SecretSource,
  systemClock,
} from "@moriyoshi/seifert-core";
import { z } from "zod";
import {
  NOTIFIER_APP_KEY_SECRET_BINDING,
  selectionConfigSchema,
} from "./deployment.js";
import { GithubPrNotifier } from "./notifier.js";

export const configSchema = selectionConfigSchema.extend({
  /** The Secrets Manager ARN of the App's key; by default the `SEIFERT_NOTIFIER_GITHUB_APP_KEY_SECRET` binding. */
  privateKeySecret: z.string().min(1).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  secretSource: SecretSource;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: Logger;
}

export {
  githubPrNotifier,
  infra,
  manifest,
  NOTIFIER_APP_KEY_SECRET_BINDING,
} from "./deployment.js";
export { GithubPrNotifier, statusOf } from "./notifier.js";

/** The GitHub commit-status `Notifier`: WebCrypto App JWTs, fetch, no SDK. */
export function create(config: Config, bindings: Bindings): Notifier {
  const parsed = configSchema.parse(config);
  const identifier =
    parsed.privateKeySecret ??
    bindings.environment?.[NOTIFIER_APP_KEY_SECRET_BINDING];
  if (!identifier)
    throw new Error(
      `notifier-github-pr needs privateKeySecret or ${NOTIFIER_APP_KEY_SECRET_BINDING}`,
    );
  return new GithubPrNotifier({
    appId: parsed.appId,
    installationId: parsed.installationId,
    apiUrl: (parsed.apiUrl ?? "https://api.github.com").replace(/\/+$/, ""),
    context: parsed.context,
    ...(parsed.targetUrl ? { targetUrl: parsed.targetUrl } : {}),
    privateKey: () => bindings.secretSource.read(identifier),
    requestTimeoutMs: parsed.requestTimeoutMs ?? 10_000,
    fetch: (bindings.fetch ?? globalThis.fetch).bind(globalThis),
    clock: bindings.clock ?? systemClock,
    ...(bindings.logger ? { logger: bindings.logger } : {}),
  });
}
