// Seifert's own (not forked from errtraq): STS's query API over `awsRequest` (SigV4, fetch), for
// the runner's sessions and the API's validation of lent credentials (S8). Web-standard.
import { type AwsCredentials, AwsRequestError, awsRequest } from "./index.js";

export interface StsOptions {
  /** The STS region (regional endpoint `https://sts.<region>.amazonaws.com`). */
  region: string;
  /** Another endpoint (an emulator, a VPC endpoint): an origin without a path. */
  endpoint?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** An STS refusal, by its error code (`AccessDenied`, `ExpiredToken`, `RegionDisabledException`). */
export class StsError extends Error {
  override name = "StsError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface StsCredentials extends AwsCredentials {
  sessionToken: string;
  expiration: Date;
}

function stsEndpoint(options: StsOptions): string {
  if (options.endpoint) return options.endpoint.replace(/\/+$/, "");
  const suffix = options.region.startsWith("cn-")
    ? "amazonaws.com.cn"
    : "amazonaws.com";
  return `https://sts.${options.region}.${suffix}`;
}

async function stsCall(
  options: StsOptions,
  credentials: () => Promise<AwsCredentials>,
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
      ...(options.fetch ? { fetch: options.fetch } : {}),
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

export interface AssumeRoleRequest {
  roleArn: string;
  /** At most 64 of `[\w+=,.@-]`. */
  sessionName: string;
  /** Session tags, none transitive. */
  tags: Readonly<Record<string, string>>;
  sourceIdentity?: string;
  /** Seconds; at most 3600 for a chained session. */
  durationSeconds?: number;
}

/** `AssumeRole` with `parent`'s credentials. */
export async function assumeRole(
  sts: StsOptions,
  parent: () => Promise<AwsCredentials>,
  request: AssumeRoleRequest,
): Promise<StsCredentials> {
  const params: Record<string, string> = {
    Action: "AssumeRole",
    RoleArn: request.roleArn,
    RoleSessionName: request.sessionName,
    DurationSeconds: String(request.durationSeconds ?? 3600),
  };
  Object.entries(request.tags).forEach(([key, value], i) => {
    params[`Tags.member.${i + 1}.Key`] = key;
    params[`Tags.member.${i + 1}.Value`] = value;
  });
  if (request.sourceIdentity) params.SourceIdentity = request.sourceIdentity;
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

/** `GetCallerIdentity`: the credentials' account and ARN. */
export async function callerIdentity(
  sts: StsOptions,
  credentials: () => Promise<AwsCredentials>,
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

/**
 * Validation of lent credentials (S8): the API's caller identity and trial `AssumeRole`, in the
 * stack's region (or at `endpoint`). Errors are `StsError` with STS's code only.
 */
export function stsVerifier(options: {
  endpoint?: string;
  fetch?: typeof fetch;
}) {
  const sts = (region: string): StsOptions => ({
    region,
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return {
    callerIdentity: (credentials: AwsCredentials, region: string) =>
      callerIdentity(sts(region), async () => credentials),
    async assumeRole(
      credentials: AwsCredentials,
      request: AssumeRoleRequest & { region: string },
    ): Promise<void> {
      const { region, ...rest } = request;
      await assumeRole(sts(region), async () => credentials, rest);
    },
  };
}
