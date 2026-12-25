import { readFile } from "node:fs/promises";
import {
  approvalResponseSchema,
  cancelResponseSchema,
  type DecisionRequest,
  decisionRequestSchema,
  decisionResponseSchema,
  errorResponseSchema,
  IDEMPOTENCY_HEADER,
  idempotencyKeySchema,
  jobDetailResponseSchema,
  jobResponseSchema,
  type ReasonRequest,
  type RedeemDropCodeRequest,
  reasonRequestSchema,
  redeemDropCodeRequestSchema,
  type SubmitJobRequest,
  type SupplyCredentialsRequest,
  submitJobRequestSchema,
  supplyCredentialsRequestSchema,
  supplyCredentialsResponseSchema,
} from "@moriyoshi/seifert-http";
import type { z } from "zod";

/**
 * The CLI's API client over the Bearer-JWS API (`http/api-schema.ts` for both sides). Requests are
 * checked against the same strict schemas the server uses before anything is sent; answers are
 * parsed, and an error answer becomes an {@link ApiClientError} with the server's code, message and
 * setting paths. Token acquisition beyond a given token (device-code flows, GitHub Actions' OIDC
 * request) is Later.
 */

export class ApiClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly issues: readonly { path: string; message: string }[] = [],
    readonly jobId?: string,
  ) {
    super(message);
  }
}

export interface TokenSources {
  token?: string;
  tokenFile?: string;
  environment: Readonly<Record<string, string | undefined>>;
}

/** The Bearer token: `--token`, else `--token-file`, else `SEIFERT_TOKEN`, else `SEIFERT_TOKEN_FILE`. */
export async function resolveToken(sources: TokenSources): Promise<string> {
  const file = sources.tokenFile ?? sources.environment.SEIFERT_TOKEN_FILE;
  const token =
    sources.token ??
    (sources.tokenFile !== undefined
      ? await readFile(sources.tokenFile, "utf8")
      : (sources.environment.SEIFERT_TOKEN ??
        (file !== undefined ? await readFile(file, "utf8") : undefined)));
  const trimmed = token?.trim();
  if (!trimmed)
    throw new Error(
      "no token: pass --token or --token-file, or set SEIFERT_TOKEN or SEIFERT_TOKEN_FILE",
    );
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed))
    throw new Error("the token is not a compact JWS");
  return trimmed;
}

export interface ClientOptions {
  url: string;
  /** The Bearer token; absent only for a drop code redemption, which the code authenticates. */
  token?: string;
  fetch?: typeof fetch;
}

export class SeifertClient {
  private readonly base: URL;
  constructor(private readonly options: ClientOptions) {
    const base = new URL(options.url);
    if (
      base.protocol !== "https:" &&
      !(
        base.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)
      )
    )
      throw new Error(
        "the API URL must be https (plain http only for a loopback address)",
      );
    this.base = base;
  }

  private async call<T extends z.ZodType>(
    method: string,
    path: string,
    schema: T,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: z.output<T> }> {
    const url = new URL(
      path.replace(/^\//, ""),
      `${this.base.href.replace(/\/?$/, "/")}`,
    );
    const response = await (this.options.fetch ?? fetch)(url, {
      method,
      headers: {
        ...(this.options.token
          ? { authorization: `Bearer ${this.options.token}` }
          : {}),
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ApiClientError(
        response.status,
        "invalid-response",
        `the API answered ${response.status} without JSON`,
      );
    }
    if (!response.ok) {
      const error = errorResponseSchema.safeParse(data);
      if (error.success)
        throw new ApiClientError(
          response.status,
          error.data.error.code,
          error.data.error.message,
          error.data.error.issues,
          error.data.error.jobId,
        );
      throw new ApiClientError(
        response.status,
        "invalid-response",
        `the API answered ${response.status}`,
      );
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success)
      throw new ApiClientError(
        response.status,
        "invalid-response",
        "the API's answer does not match the schema",
      );
    return { status: response.status, body: parsed.data };
  }

  submit(stack: string, request: SubmitJobRequest, idempotencyKey?: string) {
    const body = submitJobRequestSchema.parse(request);
    const headers: Record<string, string> = idempotencyKey
      ? { [IDEMPOTENCY_HEADER]: idempotencyKeySchema.parse(idempotencyKey) }
      : {};
    return this.call(
      "POST",
      `v1/stacks/${encodeURIComponent(stack)}/jobs`,
      jobResponseSchema,
      body,
      headers,
    );
  }

  job(jobId: string) {
    return this.call(
      "GET",
      `v1/jobs/${encodeURIComponent(jobId)}`,
      jobDetailResponseSchema,
    );
  }

  cancel(jobId: string, request: ReasonRequest = {}) {
    return this.call(
      "POST",
      `v1/jobs/${encodeURIComponent(jobId)}/cancel`,
      cancelResponseSchema,
      reasonRequestSchema.parse(request),
    );
  }

  approval(planId: string) {
    return this.call(
      "GET",
      `v1/plans/${encodeURIComponent(planId)}/approval`,
      approvalResponseSchema,
    );
  }

  decide(planId: string, request: DecisionRequest, idempotencyKey?: string) {
    const headers: Record<string, string> = idempotencyKey
      ? { [IDEMPOTENCY_HEADER]: idempotencyKeySchema.parse(idempotencyKey) }
      : {};
    return this.call(
      "POST",
      `v1/plans/${encodeURIComponent(planId)}/decisions`,
      decisionResponseSchema,
      decisionRequestSchema.parse(request),
      headers,
    );
  }

  /**
   * Decide on obligations of a plan, bound to the hash and fingerprints the API shows now: the
   * approval view is read first, and the decision names exactly what it showed. Without
   * `obligations`, an approval covers every obligation of an open stage the plan still needs.
   */
  async decideShown(
    planId: string,
    decision: DecisionRequest["decision"],
    options: {
      obligations?: string[];
      comment?: string;
      idempotencyKey?: string;
    } = {},
  ) {
    const { body: view } = await this.approval(planId);
    const open = (view.evaluation?.stages ?? [])
      .filter((s) => s.openedAt !== undefined || s.acceptEarly)
      .flatMap((s) => s.obligations)
      .filter((o) => o.applies && !o.met)
      .map((o) => o.id);
    const obligations = options.obligations?.length
      ? options.obligations
      : open;
    if (!obligations.length)
      throw new Error(
        `plan ${planId} has no open obligation to ${decision}; name one with --obligation`,
      );
    return this.decide(
      planId,
      {
        decision,
        obligations,
        planSha256: view.plan.sha256,
        fingerprints: Object.fromEntries(
          obligations.map((id) => [
            id,
            view.plan.obligationFingerprints[id] ?? null,
          ]),
        ),
        ...(options.comment === undefined ? {} : { comment: options.comment }),
      },
      options.idempotencyKey,
    );
  }

  /** Lend temporary credentials to one of a plan's slots (`credentials:supply`). */
  supplyCredentials(planId: string, request: SupplyCredentialsRequest) {
    return this.call(
      "POST",
      `v1/plans/${encodeURIComponent(planId)}/credentials`,
      supplyCredentialsResponseSchema,
      supplyCredentialsRequestSchema.parse(request),
    );
  }

  /**
   * Redeem a dashboard drop code (S10) with the supplier's credentials: no Bearer token, the code
   * and the credentials' principal binding authenticate the request.
   */
  redeemDropCode(request: RedeemDropCodeRequest) {
    return this.call(
      "POST",
      "v1/drop-codes/redeem",
      supplyCredentialsResponseSchema,
      redeemDropCodeRequestSchema.parse(request),
    );
  }

  unlock(stack: string, request: ReasonRequest = {}) {
    return this.call(
      "POST",
      `v1/stacks/${encodeURIComponent(stack)}/unlock`,
      jobResponseSchema,
      reasonRequestSchema.parse(request),
    );
  }
}
