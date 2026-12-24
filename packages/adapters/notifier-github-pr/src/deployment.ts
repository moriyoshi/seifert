import {
  type AdapterManifest,
  type AdapterSelection,
  deploymentValue,
  type InfraDescriptor,
  out,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** The environment binding that carries the Secrets Manager ARN of the notifier App's key. */
export const NOTIFIER_APP_KEY_SECRET_BINDING =
  "SEIFERT_NOTIFIER_GITHUB_APP_KEY_SECRET";

export const selectionConfigSchema = z.strictObject({
  /** The App ID (or client ID) of an App with `statuses: write` on the stacks' repositories. */
  appId: z.union([
    z.number().int().positive(),
    z.string().regex(/^[A-Za-z0-9.]{1,64}$/),
  ]),
  installationId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  /** `https://api.github.com` by default; a GitHub Enterprise Server's `https://<host>/api/v3`. */
  apiUrl: z.url().optional(),
  /** The commit status contexts' prefix: `<context>/<stack>/approval` and `<context>/<stack>/<kind>`. */
  context: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,32}$/)
    .default("seifert"),
  /** A link for the statuses (`{jobId}` and `{planId}` are replaced); none by default. */
  targetUrl: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: "notifier-github-pr",
  kind: "notifier",
  configSchema: selectionConfigSchema,
  capabilities: { delivery: "at-least-once", dedupe: "commit-status-context" },
  runtimes: ["node"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/github-app-secret` with `secret_suffix =
 * notifier-github-app-private-key`): the Secrets Manager secret the operator puts the notifier
 * App's private key into, and `publish`, `secretsmanager:GetSecretValue` on it. A separate App
 * from the source's: this one needs `statuses: write`, the source's only `contents: read`.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "github-app-secret",
    outputs: {
      secret_arn: "string",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: () => ({
    name: deploymentValue("name"),
    protection: deploymentValue("protection"),
    tags: deploymentValue("tags"),
    secret_suffix: "notifier-github-app-private-key",
  }),
  resources: { primary: out("secret_arn") },
  capabilities: {
    publish: { primary: out("policies", "publish", "primary") },
  },
  bindings: [
    {
      name: NOTIFIER_APP_KEY_SECRET_BINDING,
      kind: "env",
      purpose: "primary",
      capabilities: ["publish"],
      value: out("secret_arn"),
    },
  ],
};

/** The notifier selection that posts commit statuses on the stacks' GitHub commits. */
export function githubPrNotifier(
  config: SelectionConfig,
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config: selectionConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-notifier-github-pr",
  };
}
