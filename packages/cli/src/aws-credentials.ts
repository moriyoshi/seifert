import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile as fsReadFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type LentCredentials,
  lentCredentialsSchema,
} from "@moriyoshi/seifert-core";

/**
 * The approver's own AWS credentials for `seifert approve --with-credentials` and `seifert lend`
 * (ARCHITECTURE.md, "Supplying credentials"), from the standard places the AWS CLI and SDKs use,
 * without an AWS SDK:
 *
 * 1. the environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and
 *    `AWS_CREDENTIAL_EXPIRATION`, as `aws configure export-credentials --format env` prints them),
 *    unless a profile is named;
 * 2. the profile (`--profile`, `AWS_PROFILE`, else `default`) in the shared config file
 *    (`AWS_CONFIG_FILE`, `~/.aws/config`): IAM Identity Center (`sso_session` or the legacy
 *    `sso_start_url`, with `sso_account_id` and `sso_role_name`) through the token `aws sso
 *    login` cached in `~/.aws/sso/cache`, or `credential_process`.
 *
 * Only temporary credentials with a known expiry are lent: static keys in the credentials file
 * carry no expiry and are refused, as are `role_arn` profiles (export them first).
 */
export interface AwsCredentialSources {
  environment: Readonly<Record<string, string | undefined>>;
  profile?: string;
  home?: string;
  readFile?: (path: string) => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
  /** Runs a `credential_process` command through `/bin/sh -c` and returns its stdout. */
  runProcess?: (command: string) => Promise<string>;
}

export interface ResolvedAwsCredentials {
  credentials: LentCredentials;
  /** Where they came from (`environment`, `sso:<profile>`, `process:<profile>`). */
  source: string;
}

export class AwsCredentialsError extends Error {
  override name = "AwsCredentialsError";
}

/** Sections of an INI file (`[name]`, `key = value`); `[profile x]` is named `profile x`. */
export function parseIni(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (header) {
      const name = (header[1] as string).replace(/\s+/g, " ");
      current = sections.get(name) ?? new Map();
      sections.set(name, current);
      continue;
    }
    const at = line.indexOf("=");
    if (at <= 0 || !current) continue;
    current.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  return sections;
}

function lent(
  input: {
    accessKeyId?: unknown;
    secretAccessKey?: unknown;
    sessionToken?: unknown;
    expiration?: unknown;
  },
  from: string,
): LentCredentials {
  const parsed = lentCredentialsSchema.safeParse(input);
  if (!parsed.success)
    throw new AwsCredentialsError(
      `${from}: not temporary credentials with an expiry (${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")})`,
    );
  return parsed.data;
}

const defaultRunProcess = (command: string) =>
  new Promise<string>((resolve, reject) => {
    execFile(
      "/bin/sh",
      ["-c", command],
      { timeout: 60_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

export async function resolveAwsCredentials(
  sources: AwsCredentialSources,
): Promise<ResolvedAwsCredentials> {
  const env = sources.environment;
  const now = sources.now ?? Date.now;
  const read = sources.readFile ?? ((path) => fsReadFile(path, "utf8"));
  const home = sources.home ?? homedir();
  if (!sources.profile && env.AWS_ACCESS_KEY_ID) {
    if (!env.AWS_SESSION_TOKEN || !env.AWS_CREDENTIAL_EXPIRATION)
      throw new AwsCredentialsError(
        "the environment's AWS credentials need AWS_SESSION_TOKEN and AWS_CREDENTIAL_EXPIRATION (aws configure export-credentials --format env); only temporary credentials are lent",
      );
    const expiration = Date.parse(env.AWS_CREDENTIAL_EXPIRATION);
    if (Number.isNaN(expiration))
      throw new AwsCredentialsError(
        "AWS_CREDENTIAL_EXPIRATION is not an ISO 8601 time",
      );
    return {
      source: "environment",
      credentials: lent(
        {
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
          sessionToken: env.AWS_SESSION_TOKEN,
          expiration: new Date(expiration).toISOString(),
        },
        "the environment",
      ),
    };
  }
  const profile = sources.profile ?? env.AWS_PROFILE ?? "default";
  const configPath = env.AWS_CONFIG_FILE ?? join(home, ".aws", "config");
  const credentialsPath =
    env.AWS_SHARED_CREDENTIALS_FILE ?? join(home, ".aws", "credentials");
  const optional = (path: string) =>
    read(path).then(
      (text) => parseIni(text),
      () => new Map<string, Map<string, string>>(),
    );
  const [config, shared] = await Promise.all([
    optional(configPath),
    optional(credentialsPath),
  ]);
  const section = config.get(
    profile === "default" ? "default" : `profile ${profile}`,
  );
  if (shared.get(profile)?.has("aws_access_key_id") && !section)
    throw new AwsCredentialsError(
      `profile ${profile} holds static keys in ${credentialsPath}, which carry no expiry; lend temporary credentials (aws configure export-credentials --format env)`,
    );
  if (!section)
    throw new AwsCredentialsError(
      `no AWS credentials: no profile ${profile} in ${configPath} and no AWS_ACCESS_KEY_ID`,
    );
  const ssoSession = section.get("sso_session");
  const startUrl = ssoSession
    ? config.get(`sso-session ${ssoSession}`)?.get("sso_start_url")
    : section.get("sso_start_url");
  if (startUrl) {
    const region = ssoSession
      ? config.get(`sso-session ${ssoSession}`)?.get("sso_region")
      : section.get("sso_region");
    const account = section.get("sso_account_id");
    const role = section.get("sso_role_name");
    if (!region || !account || !role)
      throw new AwsCredentialsError(
        `profile ${profile}: an Identity Center profile needs sso_region, sso_account_id and sso_role_name`,
      );
    const cacheKey = ssoSession ?? startUrl;
    const cacheFile = join(
      home,
      ".aws",
      "sso",
      "cache",
      `${createHash("sha1").update(cacheKey).digest("hex")}.json`,
    );
    let token: { accessToken?: unknown; expiresAt?: unknown };
    try {
      token = JSON.parse(await read(cacheFile));
    } catch {
      throw new AwsCredentialsError(
        `profile ${profile}: no Identity Center sign-in cached; run aws sso login --profile ${profile}`,
      );
    }
    if (
      typeof token.accessToken !== "string" ||
      typeof token.expiresAt !== "string" ||
      Date.parse(token.expiresAt) <= now()
    )
      throw new AwsCredentialsError(
        `profile ${profile}: the Identity Center sign-in has expired; run aws sso login --profile ${profile}`,
      );
    const url = new URL(
      `https://portal.sso.${region}.amazonaws.com/federation/credentials`,
    );
    url.searchParams.set("account_id", account);
    url.searchParams.set("role_name", role);
    const response = await (sources.fetch ?? fetch)(url, {
      headers: { "x-amz-sso_bearer_token": token.accessToken },
    });
    if (!response.ok)
      throw new AwsCredentialsError(
        `profile ${profile}: Identity Center refused the role credentials (HTTP ${response.status})`,
      );
    const body = (await response.json()) as {
      roleCredentials?: Record<string, unknown>;
    };
    const role_ = body.roleCredentials ?? {};
    return {
      source: `sso:${profile}`,
      credentials: lent(
        {
          accessKeyId: role_.accessKeyId,
          secretAccessKey: role_.secretAccessKey,
          sessionToken: role_.sessionToken,
          expiration:
            typeof role_.expiration === "number"
              ? new Date(role_.expiration).toISOString()
              : undefined,
        },
        `profile ${profile}`,
      ),
    };
  }
  const process_ = section.get("credential_process");
  if (process_) {
    const output = await (sources.runProcess ?? defaultRunProcess)(process_);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(output);
    } catch {
      throw new AwsCredentialsError(
        `profile ${profile}: credential_process printed no JSON`,
      );
    }
    if (parsed.Version !== 1)
      throw new AwsCredentialsError(
        `profile ${profile}: credential_process output is not Version 1`,
      );
    return {
      source: `process:${profile}`,
      credentials: lent(
        {
          accessKeyId: parsed.AccessKeyId,
          secretAccessKey: parsed.SecretAccessKey,
          sessionToken: parsed.SessionToken,
          expiration:
            typeof parsed.Expiration === "string" &&
            !Number.isNaN(Date.parse(parsed.Expiration))
              ? new Date(parsed.Expiration).toISOString()
              : undefined,
        },
        `profile ${profile}`,
      ),
    };
  }
  throw new AwsCredentialsError(
    `profile ${profile}: only Identity Center and credential_process profiles are read (role_arn and static keys are not); export temporary credentials with aws configure export-credentials --format env`,
  );
}
