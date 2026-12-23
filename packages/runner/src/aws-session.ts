import { createHash } from "node:crypto";
import {
  AwsRequestError,
  awsRequest,
  credentialProvider,
  type AwsCredentials as SigningCredentials,
} from "@moriyoshi/seifert-aws-signing";
import type {
  AwsCredentials,
  CredentialProvider,
} from "./credentials-endpoint.js";

/**
 * The runner's AWS sessions (ARCHITECTURE.md, "Runner writes" and "Target access"), over STS's
 * query API with SigV4 (`seifert-aws-signing`); there is no AWS SDK.
 *
 * - **Base credentials** are the executor's identity (the ECS task role through the container
 *   credentials endpoint, static keys in tests). They may only assume the job role.
 * - **The job session** is `AssumeRole` into the job role with the session tags `seifert:job`,
 *   `seifert:stack`, `seifert:plan` and no transitive tags; every data-plane grant (store, blob,
 *   vault) is on it, scoped by the tags.
 * - **The target session** (the stack's `planAccess` role for a plan, its target role for an
 *   apply or unlock) is `AssumeRole` from the job session with the same tags and `SourceIdentity`
 *   set to the requester. It is what the credentials endpoint serves Terraform.
 *
 * Each is role chaining, so it lasts at most an hour; a session is re-assumed (from a fresh parent)
 * once less than {@link REFRESH_MARGIN_MS} of it is left.
 */
export const REFRESH_MARGIN_MS = 10 * 60_000;
export const SESSION_TAG_KEYS = [
  "seifert:job",
  "seifert:stack",
  "seifert:plan",
] as const;

export interface Session {
  credentials(): Promise<AwsCredentials>;
}

export interface StsOptions {
  /** The STS region (regional endpoint `https://sts.<region>.amazonaws.com`). */
  region: string;
  endpoint?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

function stsEndpoint(options: StsOptions): string {
  if (options.endpoint) return options.endpoint.replace(/\/+$/, "");
  const suffix = options.region.startsWith("cn-")
    ? "amazonaws.com.cn"
    : "amazonaws.com";
  return `https://sts.${options.region}.${suffix}`;
}

/** An STS refusal, by its error code (`AccessDenied`, `RegionDisabledException`). */
export class StsError extends Error {
  override name = "StsError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function stsCall(
  options: StsOptions,
  credentials: () => Promise<SigningCredentials>,
  params: Record<string, string>,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await awsRequest({
      service: "sts",
      region: options.region,
      url: `${stsEndpoint(options)}/`,
      method: "POST",
      body: new URLSearchParams({
        Version: "2011-06-15",
        ...params,
      }).toString(),
      protocol: "json",
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        accept: "application/json",
      },
      credentials,
      fetch: options.fetch,
    });
  } catch (error) {
    if (error instanceof AwsRequestError)
      throw new StsError(
        error.code ?? `HTTP${error.status ?? ""}`,
        `STS ${params.Action} failed (${error.code ?? error.status ?? "error"})`,
      );
    throw error;
  }
  return (await response.json()) as Record<string, unknown>;
}

/**
 * `SourceIdentity` for a canonical principal ID: STS allows 2 to 64 of `[\w+=,.@-]`. A canonical
 * ID that fits is used as it is; otherwise every other character becomes `_` and a digest of the
 * original keeps distinct IDs distinct (`gha:repo/123` is `gha_repo_123_<8 hex>`).
 */
export function sourceIdentityOf(canonicalId: string): string {
  if (/^[\w+=,.@-]{2,64}$/.test(canonicalId)) return canonicalId;
  const digest = createHash("sha256")
    .update(canonicalId, "utf8")
    .digest("hex")
    .slice(0, 8);
  const cleaned = canonicalId.replace(/[^\w+=,.@-]/g, "_").slice(0, 64 - 9);
  return `${cleaned}_${digest}`;
}

export interface AssumeRoleOptions {
  roleArn: string;
  /** At most 64 of `[\w+=,.@-]`; the runner uses `seifert-<jobId>`, shortened. */
  sessionName: string;
  tags: Readonly<Record<(typeof SESSION_TAG_KEYS)[number], string>>;
  sourceIdentity?: string;
  /** Seconds; at most 3600 for a chained session. */
  durationSeconds?: number;
}

/** `RoleSessionName` for a job: `seifert-<jobId>` within STS's 64 characters. */
export function sessionNameOf(jobId: string): string {
  const name = `seifert-${jobId}`.replace(/[^\w+=,.@-]/g, "_");
  return name.length <= 64
    ? name
    : `${name.slice(0, 55)}-${createHash("sha256").update(jobId).digest("hex").slice(0, 8)}`;
}

/** `AssumeRole`; the tags are session tags, none transitive. */
export async function assumeRole(
  sts: StsOptions,
  parent: () => Promise<SigningCredentials>,
  options: AssumeRoleOptions,
): Promise<AwsCredentials> {
  const params: Record<string, string> = {
    Action: "AssumeRole",
    RoleArn: options.roleArn,
    RoleSessionName: options.sessionName,
    DurationSeconds: String(options.durationSeconds ?? 3600),
  };
  SESSION_TAG_KEYS.forEach((key, i) => {
    params[`Tags.member.${i + 1}.Key`] = key;
    params[`Tags.member.${i + 1}.Value`] = options.tags[key];
  });
  if (options.sourceIdentity) params.SourceIdentity = options.sourceIdentity;
  const body = await stsCall(sts, parent, params);
  const result = (
    body.AssumeRoleResponse as
      | { AssumeRoleResult?: { Credentials?: Record<string, unknown> } }
      | undefined
  )?.AssumeRoleResult?.Credentials;
  const ok = (v: unknown): v is string => typeof v === "string" && v !== "";
  if (
    !result ||
    !ok(result.AccessKeyId) ||
    !ok(result.SecretAccessKey) ||
    !ok(result.SessionToken)
  )
    throw new StsError(
      "InvalidResponse",
      "STS AssumeRole returned no credentials",
    );
  const expiration = result.Expiration;
  return {
    accessKeyId: result.AccessKeyId,
    secretAccessKey: result.SecretAccessKey,
    sessionToken: result.SessionToken,
    // With `accept: application/json` STS writes the expiry as epoch seconds.
    expiration: new Date(
      typeof expiration === "number"
        ? expiration * 1000
        : typeof expiration === "string"
          ? Date.parse(expiration)
          : (sts.now ?? Date.now)() + 15 * 60_000,
    ),
  };
}

/** `GetCallerIdentity`: the session's account and ARN. */
export async function callerIdentity(
  sts: StsOptions,
  credentials: () => Promise<SigningCredentials>,
): Promise<{ account: string; arn: string }> {
  const body = await stsCall(sts, credentials, { Action: "GetCallerIdentity" });
  const result = (
    body.GetCallerIdentityResponse as
      | { GetCallerIdentityResult?: { Account?: unknown; Arn?: unknown } }
      | undefined
  )?.GetCallerIdentityResult;
  if (typeof result?.Account !== "string" || typeof result.Arn !== "string")
    throw new StsError(
      "InvalidResponse",
      "STS GetCallerIdentity answered oddly",
    );
  return { account: result.Account, arn: result.Arn };
}

/** A role session that re-assumes itself from its parent before it expires. */
export class AssumedRoleSession implements Session, CredentialProvider {
  private current: AwsCredentials | undefined;
  private pending: Promise<AwsCredentials> | undefined;

  constructor(
    private readonly sts: StsOptions,
    private readonly parent: Session,
    private readonly options: AssumeRoleOptions,
  ) {}

  async credentials(): Promise<AwsCredentials> {
    const now = (this.sts.now ?? Date.now)();
    if (
      this.current &&
      this.current.expiration.getTime() - now > REFRESH_MARGIN_MS
    )
      return this.current;
    this.pending ??= assumeRole(
      this.sts,
      () => this.parent.credentials(),
      this.options,
    ).finally(() => {
      this.pending = undefined;
    });
    this.current = await this.pending;
    return this.current;
  }
}

/**
 * The executor's own credentials: the ECS task role (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`
 * at 169.254.170.2, or a full URI), else static keys. They never reach Terraform (its
 * environment is built from an allow-list).
 */
export function baseSession(
  environment: Readonly<Record<string, string | undefined>>,
  region: string,
  fetchImpl?: typeof fetch,
): Session {
  const env: Record<string, string | undefined> = { ...environment };
  if (
    env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI &&
    !env.AWS_CONTAINER_CREDENTIALS_FULL_URI
  )
    env.AWS_CONTAINER_CREDENTIALS_FULL_URI = `http://169.254.170.2${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}`;
  const provider = credentialProvider(
    {
      environment: env,
      readFile: async () => {
        throw new Error("the runner reads no token files");
      },
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    },
    region,
  );
  return {
    async credentials() {
      const value = await provider();
      return {
        accessKeyId: value.accessKeyId,
        secretAccessKey: value.secretAccessKey,
        ...(value.sessionToken ? { sessionToken: value.sessionToken } : {}),
        expiration: value.expiration ?? new Date(Date.now() + 60 * 60_000),
      };
    },
  };
}
