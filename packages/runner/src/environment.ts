import { dirname } from "node:path";

/**
 * Terraform's environment (ARCHITECTURE.md, "Runner"). It is built from an allow-list, never by
 * deleting known keys from the runner's own environment: the only inherited variables are the few
 * in `passThrough`, and everything else is set by the runner. The runner's own credentials (the
 * Lambda function role's `AWS_*`, the ECS task-role URI, CodeBuild's variables) therefore never
 * reach Terraform, and `assertScrubbed` checks the result once more.
 */

/** Variables Terraform may inherit when the runner has them: egress proxies and TLS trust only. */
export const DEFAULT_PASS_THROUGH: readonly string[] = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

/** The AWS variables the runner itself sets for Terraform. */
const RUNNER_AWS = new Set([
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_EC2_METADATA_DISABLED",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_PROFILE",
  "AWS_STS_REGIONAL_ENDPOINTS",
]);

/** The Terraform variables the runner itself sets. */
const RUNNER_TF = new Set([
  "TF_IN_AUTOMATION",
  "TF_INPUT",
  "TF_CLI_CONFIG_FILE",
  "TF_DATA_DIR",
]);

/** Names that must never reach Terraform unless the runner set them, with why. */
const FORBIDDEN: readonly [RegExp, string][] = [
  [/^AWS_/, "AWS credentials and settings belong to the runner"],
  [/^ECS_CONTAINER_METADATA_URI/, "the ECS task metadata endpoint"],
  [
    /^(?:AWS_LAMBDA_|LAMBDA_|_HANDLER$|_X_AMZN_TRACE_ID$)/,
    "the Lambda runtime",
  ],
  [/^CODEBUILD_/, "the CodeBuild environment"],
  [
    /^TF_/,
    "Terraform settings belong to the runner (TF_LOG, TF_CLI_ARGS, TF_VAR_*, plugin caches)",
  ],
  [/^SEIFERT_/, "the runner's own settings"],
  [/^(?:GITHUB_|ACTIONS_|GH_)/, "source and CI tokens"],
  [/^(?:NODE_|npm_)/, "the runner's Node settings"],
  [/^(?:CHECKPOINT_)/, "the runner sets CHECKPOINT_DISABLE itself"],
];

export interface TerraformEnvironmentOptions {
  /** The runner's environment (`process.env`); only `passThrough` names are read from it. */
  inherited: Readonly<Record<string, string | undefined>>;
  passThrough?: readonly string[];
  terraform: string;
  home: string;
  tmpDir: string;
  dataDir: string;
  cliConfigFile: string;
  /**
   * How Terraform gets credentials: the loopback container endpoint (a stack without slots), or
   * the per-slot IMDS endpoints through a shared config file and the default slot's profile.
   */
  credentials: TerraformCredentials;
  region?: string;
}

export type TerraformCredentials =
  | { fullUri: string; token: string }
  | { configFile: string; profile: string };

export function terraformEnvironment(
  options: TerraformEnvironmentOptions,
): Record<string, string> {
  const passThrough = options.passThrough ?? DEFAULT_PASS_THROUGH;
  for (const name of passThrough) {
    const forbidden = FORBIDDEN.find(([pattern]) => pattern.test(name));
    if (forbidden || name === "PATH" || name === "HOME")
      throw new Error(
        `runner.passThrough: ${name} may not be passed to Terraform (${forbidden?.[1] ?? "set by the runner"})`,
      );
  }
  const env: Record<string, string> = {};
  for (const name of passThrough) {
    const value = options.inherited[name];
    if (value !== undefined) env[name] = value;
  }
  // The credentials endpoint is on loopback: never send its requests through a proxy.
  for (const name of ["NO_PROXY", "no_proxy"])
    if (
      env[name] !== undefined ||
      env.HTTPS_PROXY ||
      env.https_proxy ||
      env.HTTP_PROXY ||
      env.http_proxy
    )
      env[name] = [env[name], "127.0.0.1", "localhost"]
        .filter(Boolean)
        .join(",");
  Object.assign(env, {
    PATH: dirname(options.terraform),
    HOME: options.home,
    TMPDIR: options.tmpDir,
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    TF_CLI_CONFIG_FILE: options.cliConfigFile,
    TF_DATA_DIR: options.dataDir,
    CHECKPOINT_DISABLE: "1",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    AWS_STS_REGIONAL_ENDPOINTS: "regional",
  });
  if ("fullUri" in options.credentials)
    Object.assign(env, {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: options.credentials.fullUri,
      AWS_CONTAINER_AUTHORIZATION_TOKEN: options.credentials.token,
      // No fallback to instance metadata or to shared files: the endpoint is the only source.
      AWS_EC2_METADATA_DISABLED: "true",
      AWS_CONFIG_FILE: "/dev/null",
    });
  // Credential slots (verified in S8): the profiles' IMDS endpoints are the only source. No
  // container variables (the SDK prefers them for every profile), no static keys (the
  // credentials file is /dev/null), and IMDS must stay enabled (AWS_EC2_METADATA_DISABLED unset).
  else
    Object.assign(env, {
      AWS_CONFIG_FILE: options.credentials.configFile,
      AWS_PROFILE: options.credentials.profile,
    });
  if (options.region) {
    env.AWS_REGION = options.region;
    env.AWS_DEFAULT_REGION = options.region;
  }
  assertScrubbed(env);
  return env;
}

/** Throw when an environment holds anything Terraform must not see. */
export function assertScrubbed(env: Readonly<Record<string, string>>): void {
  for (const name of Object.keys(env)) {
    if (
      RUNNER_AWS.has(name) ||
      RUNNER_TF.has(name) ||
      name === "CHECKPOINT_DISABLE"
    )
      continue;
    const forbidden = FORBIDDEN.find(([pattern]) => pattern.test(name));
    if (forbidden)
      throw new Error(
        `Terraform's environment must not contain ${name}: ${forbidden[1]}`,
      );
  }
  if (env.TF_LOG !== undefined) throw new Error("TF_LOG must stay unset");
  if (
    env.AWS_PROFILE !== undefined &&
    (env.AWS_CONTAINER_CREDENTIALS_FULL_URI !== undefined ||
      env.AWS_EC2_METADATA_DISABLED !== undefined ||
      env.AWS_SHARED_CREDENTIALS_FILE !== "/dev/null")
  )
    throw new Error(
      "slot profiles exclude the container endpoint, a disabled IMDS and a credentials file",
    );
}

/**
 * A generator's environment (`generator.ts`): built from nothing. `PATH` is the generator's own
 * directory, `HOME` and `TMPDIR` are scratch; no proxies (a generator needs no network), no AWS
 * variables (the credentials endpoint is not running yet), no runner settings.
 */
export function generatorEnvironment(options: {
  command: string;
  home: string;
  tmpDir: string;
}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: dirname(options.command),
    HOME: options.home,
    TMPDIR: options.tmpDir,
    LANG: "C.UTF-8",
    NO_COLOR: "1",
  };
  assertScrubbed(env);
  return env;
}
