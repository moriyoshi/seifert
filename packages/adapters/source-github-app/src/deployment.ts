import {
  type AdapterManifest,
  type AdapterSelection,
  deploymentValue,
  type InfraDescriptor,
  out,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/**
 * The environment binding that carries the Secrets Manager ARN of the App's private key to the
 * roles that sign App JWTs (`api` resolves, `steps` mints). The runner does not get it: it fetches
 * with the token `steps` minted and stored in the vault.
 */
export const APP_KEY_SECRET_BINDING = "SEIFERT_GITHUB_APP_KEY_SECRET";

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Selection settings: which App and installation, and the bounds of each request. */
export const selectionConfigSchema = z.strictObject({
  /** The App ID (or its client ID), the JWT's `iss`. */
  appId: z.union([
    z.number().int().positive(),
    z.string().regex(/^[A-Za-z0-9.]{1,64}$/),
  ]),
  /** The installation on the account that owns the stacks' repositories. */
  installationId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  /** `https://api.github.com` by default; a GitHub Enterprise Server's `https://<host>/api/v3`. */
  apiUrl: z.url().optional(),
  /** Hosts the tarball endpoint may redirect to; `codeload.github.com` for github.com, else the API host. */
  archiveHosts: z.array(z.string().regex(HOSTNAME)).min(1).optional(),
  /** Largest compressed archive accepted, in bytes; 256 MiB by default. */
  maxArchiveBytes: z
    .number()
    .int()
    .min(1024)
    .max(2 ** 31)
    .optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  archiveTimeoutMs: z.number().int().min(1).max(3600000).optional(),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

/**
 * `fetch` needs no cloud access: the runner holds the installation token from the vault. `resolve`
 * and `mint` read the App's private key from Secrets Manager.
 */
export const manifest: AdapterManifest<SelectionConfig> = {
  id: "source-github-app",
  kind: "source",
  configSchema: selectionConfigSchema,
  capabilities: { sourceKind: "github" },
  runtimes: ["node"],
  requires: ["aws-credentials"],
  accessFreeCapabilities: ["fetch"],
};

/**
 * HCL module contract (`infra/modules/aws/github-app-secret`): a Secrets Manager secret the
 * operator puts the App's private key PEM into (the module creates no value), and one policy per
 * capability that needs it: `resolve` and `mint` are `secretsmanager:GetSecretValue` on that one
 * secret. `fetch` has no policy. The runner's egress to `api.github.com` and the archive hosts is
 * HTTPS to anywhere at the security group (hostnames need a proxy or a firewall: Later).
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
  }),
  resources: { primary: out("secret_arn") },
  capabilities: {
    resolve: { primary: out("policies", "resolve", "primary") },
    mint: { primary: out("policies", "mint", "primary") },
    fetch: { primary: null },
  },
  bindings: [
    {
      name: APP_KEY_SECRET_BINDING,
      kind: "env",
      purpose: "primary",
      capabilities: ["resolve", "mint"],
      value: out("secret_arn"),
    },
  ],
};

/** The GitHub source selection of an AWS deployment, keyed under `sources`. */
export function githubAppSource(
  config: SelectionConfig,
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config: selectionConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-source-github-app",
  };
}
