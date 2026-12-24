import { createHash } from "node:crypto";
import {
  credentialProvider,
  type AwsCredentials as SigningCredentials,
  type StsOptions,
  assumeRole as stsAssumeRole,
  callerIdentity as stsCallerIdentity,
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

export { StsError, type StsOptions } from "@moriyoshi/seifert-aws-signing";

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
  return stsAssumeRole(sts, parent, {
    ...options,
    tags: Object.fromEntries(SESSION_TAG_KEYS.map((k) => [k, options.tags[k]])),
  });
}

/** `GetCallerIdentity`: the session's account and ARN. */
export const callerIdentity = stsCallerIdentity;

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
