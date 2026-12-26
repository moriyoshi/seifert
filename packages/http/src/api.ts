/**
 * The Bearer-JWS API (ARCHITECTURE.md, "Components", "Authentication" and "Authorization"): the
 * `api` role's Hono app. It verifies the token (`createAuthenticator` with the `api` entry point),
 * authorizes each request on the stack it concerns, and acts through the scheduler (which writes
 * the job) and the `Orchestrator` port (which starts or stops its workflow). It never runs
 * Terraform. Request and response shapes are in `api-schema.ts`.
 *
 * - `POST /v1/stacks/{stack}/jobs` submits a plan (`plan:create`), an apply or an auto job
 *   (`apply:create`). Variables are checked against the registry and the source is resolved and
 *   pinned by `Scheduler.submit`; an apply or auto job of a stack with `requireSourceShaClaim`
 *   must pin the commit of the token's `sha` claim. An `Idempotency-Key` header makes the
 *   submission safe to retry: the job ID is derived from the requester and the key, and a retry
 *   of the same request returns the same job (`200`) and starts its workflow again (idempotent).
 * - `GET /v1/jobs/{jobId}` (`stack:read`): the job and its runner's records.
 * - `GET /v1/stacks/{stack}/queue` (`stack:read`): the lease, the attention and the queue.
 * - `POST /v1/jobs/{jobId}/cancel` (`job:cancel`): a job that does not hold the lease is
 *   cancelled at once and its workflow stopped (`200`); a running one is asked to stop
 *   (`Scheduler.requestCancel`, `202`): its workflow stops the executor through the runner's
 *   graceful stop and records the runner's outcome, which releases the lease.
 * - `POST /v1/stacks/{stack}/unlock` (`stack:unlock`): the force-unlock job.
 * - `GET /v1/plans/{planId}/approval` (`stack:read`): the plan's obligation matrix (the
 *   evaluator's result), its decisions, and the obligations the caller may decide on.
 * - `POST /v1/plans/{planId}/decisions` (`plan:approve`): approve, reject or withdraw obligations
 *   of a plan waiting for approval, bound to the plan hash and fingerprints the approver saw;
 *   eligibility, separation of duties and stage rules are the evaluator's (`decisionIssues`). The
 *   decision is written conditionally on the plan record, and its gate's wait is resumed.
 *   Approvals are given here (and through the CLI) only: notifications are outbound.
 * - `POST /v1/plans/{planId}/credentials` (`credentials:supply`, S8): lend temporary credentials
 *   to one of the plan's slots, while its job awaits approval or credentials. They are validated
 *   (`CredentialVerifier`: the caller identity in the slot's account, the principal binding, a
 *   trial `AssumeRole` in assume mode, the expiry), encrypted (`credentialsContext`: the API can
 *   encrypt, never decrypt) and stored; the gate's wait is resumed.
 *
 * S10 adds the views the dashboard reads (both entry points; `stack:read`): `GET /v1/me`,
 * `GET /v1/me/queue`, `GET /v1/stacks`, `GET /v1/stacks/{stack}`, `GET /v1/stacks/{stack}/audit`,
 * `GET /v1/plans/{planId}` (the plan and the effective policy), `GET /v1/plans/{planId}/changes`
 * (sensitive values masked), `GET /v1/jobs/{jobId}/progress` and `GET /v1/jobs/{jobId}/log`
 * (cursor polling); and drop codes: `POST /v1/plans/{planId}/drop-codes` (dashboard only,
 * `credentials:supply`) issues a short-lived single-use code for one slot, and
 * `POST /v1/drop-codes/redeem` (API only) takes it with the supplier's credentials, which must
 * bind to the principal the code was issued to. The redemption carries no Bearer token: the
 * code (128 random bits, 10 minutes, one use) and the credentials' principal binding are its
 * authentication. TODO(Later): opt-in pasting of credentials into the dashboard per stack.
 *
 * The dashboard entry point (`entry: "dashboard"`, mounted under `/api` by `dashboard.ts`) is the
 * same app with two more rules: writes need `X-Seifert-Csrf: 1` and a JSON body type, and
 * approve, reject, unlock and cancel need a recent sign-in (`recentAuth`).
 *
 * Errors name the reason (`errorResponseSchema`); `403` when no grant allows the request.
 */
import {
  type AdvanceEvent,
  type ApprovalEvaluation,
  AUDIT_CURSOR,
  acceptVerdict,
  authorize,
  type BlobStore,
  boundPrincipal,
  type ChangeView,
  type Clock,
  type CredentialRecord,
  type CredentialSlot,
  CredentialVerificationError,
  type CredentialVerifier,
  credentialsContext,
  type DecisionRecord,
  decisionIssues,
  eligibleForObligation,
  evaluateApproval,
  expiryIssue,
  type JobRecord,
  type JsonValue,
  jobBlobKey,
  LEASED_STATUSES,
  type Logger,
  type Orchestrator,
  type PlanRecord,
  type PrincipalSnapshot,
  parseDuration,
  parsePlan,
  planBlobKey,
  planChangeViews,
  planIsCurrent,
  type RecentAuthSettings,
  type Scheduler,
  type Scope,
  type StackEntryView,
  type Store,
  sessionTags,
  sourceIdentityFor,
  sourceShaAllowed,
  stsSessionName,
  supplierIssues,
  TERMINAL_STATUSES,
  type Vault,
  type VerdictKeys,
} from "@moriyoshi/seifert-core";
import { type Context, Hono } from "hono";
import type { z } from "zod";
import {
  type ApiErrorCode,
  type CredentialSlotView,
  type DecisionView,
  decisionRequestSchema,
  dropCodeRequestSchema,
  IDEMPOTENCY_HEADER,
  idempotencyKeySchema,
  type JobView,
  reasonRequestSchema,
  redeemDropCodeRequestSchema,
  submitJobRequestSchema,
  supplyCredentialsRequestSchema,
  verdictDeliverySchema,
} from "./api-schema.js";
import {
  type Authentication,
  type AuthResult,
  csrfAllowed,
  csrfRequired,
  recentAuthIssue,
  type SensitiveAction,
} from "./auth.js";

export interface ApiOptions {
  /** The `api` entry point's authenticator (`createAuthenticator({ entry: "api", ... })`). */
  authenticate: (request: Request) => Promise<AuthResult>;
  scheduler: Scheduler;
  store: Store;
  /** The stack registry. */
  stacks: (name: string) => StackEntryView | undefined;
  orchestrator: Orchestrator;
  clock: Clock;
  /** The force-unlock job's timeout, at most the stack's `maxTimeout`. Default 15 minutes. */
  unlockTimeoutMs?: number;
  /** Encrypts lent credentials (S8); the API's vault grant is encrypt only. */
  vault?: Vault;
  /** Validates lent credentials through STS (S8). Without it (and a vault) supplies are refused. */
  verifier?: CredentialVerifier;
  logger?: Pick<Logger, "warn" | "error">;
  /** Which entry point this app serves (default `api`). */
  entry?: "api" | "dashboard";
  /**
   * Recent authentication for approve, reject, unlock and cancel (the dashboard's, from
   * `proxyAuth.recentAuth`). Without it the actions need no recent sign-in (the API, whose Bearer
   * tokens are bounded by each issuer's `maxLifetimeSec`).
   */
  recentAuth?: RecentAuthSettings;
  /** Every stack of the registry, for the listings (S10). */
  stackNames?: () => readonly string[];
  /** Reads plan JSON and job logs for the views (S10); without it those views answer 503. */
  blob?: BlobStore;
  /** How long a drop code lasts (S10); 10 minutes by default. */
  dropCodeTtlMs?: number;
  /**
   * The deployment's managed reviewers' public keys (S11a), by name: verdicts delivered to
   * `POST /v1/plans/{planId}/reviews/{reviewer}` must be signed by one of them.
   */
  reviewerKeys?: Readonly<Record<string, VerdictKeys>>;
  /** The public keys of the deployment's signer, served at `GET /v1/keys` (S11a). */
  signerJwks?: { keys: readonly Record<string, unknown>[] };
}

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_UNLOCK_TIMEOUT_MS = 15 * 60_000;
const STATUS: Record<ApiErrorCode, number> = {
  unauthenticated: 401,
  forbidden: 403,
  "not-found": 404,
  invalid: 400,
  unsupported: 422,
  conflict: 409,
  "needs-attention": 409,
  "idempotency-key-reused": 422,
  unavailable: 503,
  "reauthentication-required": 403,
  "csrf-required": 403,
};

interface Issue {
  path: string;
  message: string;
}

class ApiFailure extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string,
    readonly issues?: Issue[],
    readonly status = STATUS[code],
    readonly jobId?: string,
  ) {
    super(message);
  }
}

function errorBody(failure: ApiFailure) {
  return {
    error: {
      code: failure.code,
      message: failure.message,
      ...(failure.issues?.length ? { issues: failure.issues } : {}),
      ...(failure.jobId ? { jobId: failure.jobId } : {}),
    },
  };
}

/** What the API shows of a job: never the runner's inputs, the source token or the handle. */
export function jobView(job: JobRecord): JobView {
  return {
    id: job.id,
    stack: job.stack,
    kind: job.kind,
    phase: job.phase,
    status: job.status,
    version: job.version,
    submittedAt: job.submittedAt,
    updatedAt: job.updatedAt,
    requester: {
      canonicalId: job.requester.canonicalId,
      issuer: job.requester.issuer,
      actor: job.requester.actor,
    },
    ...(job.sha === undefined ? {} : { sha: job.sha }),
    ...(job.source
      ? { source: structuredClone(job.source) as Record<string, unknown> }
      : {}),
    ...(job.planId === undefined ? {} : { planId: job.planId }),
    timeoutMs: job.timeoutMs,
    queueTimeoutMs: job.queueTimeoutMs,
    ...(job.deadline === undefined ? {} : { deadline: job.deadline }),
    ...(job.variables ? { variables: structuredClone(job.variables) } : {}),
    ...(job.replacedBy ? { replacedBy: job.replacedBy } : {}),
    ...(job.outcome ? { outcome: { ...job.outcome } } : {}),
    ...(job.cancelRequested
      ? { cancelRequested: { ...job.cancelRequested } }
      : {}),
    ...(job.gate
      ? {
          gate: {
            openedAt: job.gate.openedAt,
            stages: { ...job.gate.stages },
            // The managed reviews the gate asked for (S11a), never their secret attempt keys.
            ...(job.gate.reviews
              ? {
                  reviews: Object.fromEntries(
                    Object.entries(job.gate.reviews).map(([name, r]) => [
                      name,
                      {
                        at: r.at,
                        expiresAt: r.expiresAt,
                        ...(r.sentAt === undefined ? {} : { sentAt: r.sentAt }),
                      },
                    ]),
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(job.carryOverFrom ? { carryOverFrom: job.carryOverFrom } : {}),
    ...(job.tags ? { tags: { ...job.tags } } : {}),
    ...(job.credentials ? { credentials: { ...job.credentials } } : {}),
  };
}

/** A slot and its record, without the ciphertext. */
export function credentialSlotView(
  slot: CredentialSlot,
  record: CredentialRecord | null,
): CredentialSlotView {
  return {
    slot: slot.id,
    mode: slot.mode,
    accountId: slot.accountId,
    minRemainingMs: slot.minRemainingMs,
    supplied: record !== null,
    ...(record
      ? {
          principal: {
            canonicalId: record.principal.canonicalId,
            issuer: record.principal.issuer,
            actor: record.principal.actor,
          },
          callerArn: record.callerArn,
          suppliedAt: record.suppliedAt,
          expiresAt: record.expiresAt,
        }
      : {}),
  };
}

export function decisionView(decision: DecisionRecord): DecisionView {
  return {
    id: decision.id,
    planId: decision.planId,
    at: decision.at,
    decision: decision.decision,
    obligations: [...decision.obligationIds],
    principal: {
      canonicalId: decision.principal.canonicalId,
      issuer: decision.principal.issuer,
      actor: decision.principal.actor,
    },
    ...(decision.comment === undefined ? {} : { comment: decision.comment }),
    ...(decision.carriedFrom
      ? { carriedFrom: { ...decision.carriedFrom } }
      : {}),
    ...(decision.review
      ? {
          review: {
            reviewer: decision.review.reviewer,
            risk: decision.review.risk,
            rationale: decision.review.rationale,
            findings: decision.review.findings.map((f) => ({ ...f })),
            ...(decision.review.abstain
              ? { abstain: { ...decision.review.abstain } }
              : {}),
          },
        }
      : {}),
  };
}

/** The evaluator's result without `undefined` fields (JSON-ready). */
function evaluationView(evaluation: ApprovalEvaluation) {
  return JSON.parse(JSON.stringify(evaluation)) as ApprovalEvaluation;
}

function snapshotOf(auth: Authentication): PrincipalSnapshot {
  const { principal } = auth;
  return {
    kind: principal.kind,
    issuer: principal.issuer,
    subject: principal.subject,
    canonicalId: principal.canonicalId,
    actor: principal.actor,
    claims: structuredClone(principal.claims) as Record<string, JsonValue>,
    ...(principal.resolvedClaims?.length
      ? { resolvedClaims: [...principal.resolvedClaims] }
      : {}),
  };
}

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
async function sha256Hex(text: string): Promise<string> {
  return hex(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value);
}

async function readJson<T extends z.ZodType>(
  c: Context,
  schema: T,
  optional = false,
): Promise<z.output<T>> {
  const type = c.req.header("content-type") ?? "";
  const text = await c.req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES)
    throw new ApiFailure(
      "invalid",
      `the body is larger than ${MAX_BODY_BYTES} bytes`,
      undefined,
      413,
    );
  if (!text && optional) return schema.parse({});
  if (!/^application\/json\s*(?:;|$)/i.test(type))
    throw new ApiFailure(
      "invalid",
      "the body must be application/json",
      undefined,
      415,
    );
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ApiFailure("invalid", "the body is not JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw new ApiFailure(
      "invalid",
      "the request does not match its schema",
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join(".") || "(body)",
        message: issue.message,
      })),
    );
  return parsed.data;
}

const SUBMIT_REFUSALS: Record<string, ApiErrorCode> = {
  invalid: "invalid",
  source: "invalid",
  "not-allowed": "forbidden",
  "needs-attention": "needs-attention",
  "plan-not-current": "conflict",
  "plan-not-armed": "conflict",
  "plan-not-approved": "conflict",
  "credentials-missing": "conflict",
  contended: "unavailable",
};

export function createApiApp(options: ApiOptions): Hono {
  const app = new Hono();
  const { scheduler, store, orchestrator } = options;
  // Plans, logs, audit and credential views are never kept by a browser or a shared cache.
  app.use("*", async (c, next) => {
    await next();
    if (!c.res.headers.has("cache-control"))
      c.res.headers.set("cache-control", "no-store");
  });

  const entry = options.entry ?? "api";
  async function authenticated(c: Context): Promise<Authentication> {
    const result = await options.authenticate(c.req.raw);
    if (!result.ok)
      throw new ApiFailure(
        result.status === 403 ? "forbidden" : "unauthenticated",
        result.detail,
      );
    // A proxy-authenticated (cookie-borne) write needs the CSRF header and a JSON body type,
    // which a cross-site form cannot send.
    if (
      (entry === "dashboard" || csrfRequired(result.principal)) &&
      !csrfAllowed(c.req.raw)
    )
      throw new ApiFailure(
        "csrf-required",
        "writes need the X-Seifert-Csrf: 1 header and a JSON body",
      );
    return result;
  }
  /** Approve, reject, unlock and cancel need a recent sign-in where `recentAuth` is set. */
  function recent(auth: Authentication, action: SensitiveAction): void {
    if (!options.recentAuth) return;
    const issue = recentAuthIssue(
      auth.principal,
      options.recentAuth,
      Math.floor(options.clock.now() / 1000),
    );
    if (issue)
      throw new ApiFailure(
        "reauthentication-required",
        `${action} needs a recent sign-in: ${issue}`,
      );
  }
  function allow(auth: Authentication, stack: string, scope: Scope): void {
    if (!authorize(auth.access, stack, scope))
      throw new ApiFailure(
        "forbidden",
        `no grant allows ${scope} on stack ${stack}`,
      );
  }
  function stackOf(name: string): StackEntryView {
    const stack = options.stacks(name);
    if (!stack) throw new ApiFailure("not-found", `no stack ${name}`);
    return stack;
  }
  async function jobOf(auth: Authentication, id: string, scope: Scope) {
    const job = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)
      ? await store.getJob(id)
      : null;
    if (!job) throw new ApiFailure("not-found", `no job ${id}`);
    allow(auth, job.stack, scope);
    return job;
  }

  app.onError((error, c) => {
    if (error instanceof ApiFailure)
      return c.json(errorBody(error), error.status as 400);
    options.logger?.error("API request failed", {
      class: error instanceof Error ? error.name : "unknown",
    });
    return c.json(
      {
        error: {
          code: "unavailable",
          message: "the request could not be completed",
        },
      },
      500,
    );
  });
  app.notFound((c) =>
    c.json({ error: { code: "not-found", message: "no such route" } }, 404),
  );

  app.post("/v1/stacks/:stack/jobs", async (c) => {
    const auth = await authenticated(c);
    const name = c.req.param("stack");
    const request = await readJson(c, submitJobRequestSchema);
    allow(auth, name, request.kind === "plan" ? "plan:create" : "apply:create");
    const stack = stackOf(name);
    let timeoutMs = stack.maxTimeoutMs;
    if (request.timeout !== undefined) {
      const asked = parseDuration(request.timeout);
      if (asked === undefined)
        throw new ApiFailure("invalid", "timeout is not a duration", [
          {
            path: "timeout",
            message: "a whole number followed by s, m, h or d",
          },
        ]);
      // effectiveTimeout = min(request, stack, executor): the registry keeps the stack's within
      // its executor's (ARCHITECTURE.md, "Timeouts").
      timeoutMs = Math.min(asked, stack.maxTimeoutMs);
    }
    const requester = snapshotOf(auth);
    const keyHeader = c.req.header(IDEMPOTENCY_HEADER);
    let idempotency: { key: string; request: string } | undefined;
    let jobId: string | undefined;
    if (keyHeader !== undefined) {
      const key = idempotencyKeySchema.safeParse(keyHeader);
      if (!key.success)
        throw new ApiFailure(
          "invalid",
          "the Idempotency-Key header is malformed",
          [
            {
              path: "Idempotency-Key",
              message: key.error.issues[0]?.message ?? "malformed",
            },
          ],
        );
      const keyDigest = await sha256Hex(
        `seifert-idempotency-v1\0${requester.canonicalId}\0${name}\0${key.data}`,
      );
      idempotency = {
        key: keyDigest,
        request: await sha256Hex(canonicalJson({ stack: name, ...request })),
      };
      jobId = `k${keyDigest.slice(0, 40)}`;
    }
    const outcome = await scheduler.submit({
      stack,
      kind: request.kind,
      requester,
      timeoutMs,
      ...(request.ref === undefined ? {} : { ref: request.ref }),
      ...(request.sha === undefined ? {} : { sha: request.sha }),
      ...(request.versionId === undefined
        ? {}
        : { versionId: request.versionId }),
      ...(request.planId === undefined ? {} : { planId: request.planId }),
      ...(request.allowedRefs ? { allowedRefs: request.allowedRefs } : {}),
      ...(request.variables
        ? { variables: request.variables as Record<string, JsonValue> }
        : {}),
      ...(jobId ? { jobId } : {}),
      ...(idempotency ? { idempotency } : {}),
      ...(request.carryOverFrom
        ? { carryOverFrom: request.carryOverFrom }
        : {}),
      ...(request.tags ? { tags: request.tags } : {}),
      acceptSource: ({ sha }) => {
        if (request.kind === "plan" || !stack.requireSourceShaClaim)
          return undefined;
        if (
          sha !== undefined &&
          sourceShaAllowed({
            requireSourceShaClaim: true,
            pinnedSha: sha,
            claims: auth.principal.claims,
          })
        )
          return undefined;
        return `stacks.${name}.requireSourceShaClaim: the pinned commit ${sha ?? "(none)"} is not the token's sha claim`;
      },
    });
    if (!outcome.ok) {
      if (outcome.reason === "exists") {
        if (
          outcome.job.idempotency?.request !== idempotency?.request ||
          outcome.job.stack !== name
        )
          throw new ApiFailure(
            "idempotency-key-reused",
            "the Idempotency-Key was used for a different request",
          );
        await startWorkflow(outcome.job, true);
        return c.json({ job: jobView(outcome.job) }, 200);
      }
      throw new ApiFailure(
        SUBMIT_REFUSALS[outcome.reason] ?? "invalid",
        outcome.message,
        outcome.issues,
      );
    }
    await startWorkflow(outcome.job, idempotency !== undefined);
    return c.json({ job: jobView(outcome.job) }, 201);
  });

  /** Start a submitted job's workflow; a job whose workflow cannot start is cancelled, unless the client can retry with its key. */
  async function startWorkflow(job: JobRecord, retryable: boolean) {
    try {
      await orchestrator.start({ jobId: job.id });
    } catch (error) {
      options.logger?.warn("workflow start failed", {
        jobId: job.id,
        class: error instanceof Error ? error.name : "unknown",
      });
      if (!retryable)
        await scheduler.advance(job.id, { type: "cancelled" }, undefined, {
          outcome: {
            reason: "workflow-start-failed",
            message: "the job's workflow could not be started",
          },
        });
      throw new ApiFailure(
        "unavailable",
        retryable
          ? "the job's workflow could not be started; retry with the same Idempotency-Key"
          : "the job's workflow could not be started; the job was cancelled",
        undefined,
        503,
        job.id,
      );
    }
  }

  app.get("/v1/jobs/:jobId", async (c) => {
    const auth = await authenticated(c);
    const job = await jobOf(auth, c.req.param("jobId"), "stack:read");
    const runner = await store.readRunnerRecords(job.id);
    return c.json({ job: jobView(job), runner });
  });

  app.get("/v1/stacks/:stack/queue", async (c) => {
    const auth = await authenticated(c);
    const name = c.req.param("stack");
    allow(auth, name, "stack:read");
    stackOf(name);
    const [lease, state, queue] = await Promise.all([
      store.getLease(name),
      store.getStackState(name),
      store.listQueue(name),
    ]);
    return c.json({
      stack: name,
      lease: lease
        ? {
            fencingToken: lease.fencingToken,
            ...(lease.holder ? { holder: { ...lease.holder } } : {}),
          }
        : null,
      ...(state?.attention ? { attention: { ...state.attention } } : {}),
      queue: queue.map((entry) => ({
        jobId: entry.jobId,
        kind: entry.kind,
        phase: entry.phase,
        enqueuedAt: entry.enqueuedAt,
        ...(entry.sha === undefined ? {} : { sha: entry.sha }),
      })),
    });
  });

  app.post("/v1/jobs/:jobId/cancel", async (c) => {
    const auth = await authenticated(c);
    const job = await jobOf(auth, c.req.param("jobId"), "job:cancel");
    const { reason } = await readJson(c, reasonRequestSchema, true);
    recent(auth, "cancel");
    if (TERMINAL_STATUSES.has(job.status))
      throw new ApiFailure(
        "conflict",
        `job ${job.id} is already ${job.status}`,
      );
    const principal = snapshotOf(auth);
    const requestCancel = async () => {
      const asked = await scheduler.requestCancel(job.id, principal, reason);
      if (!asked.ok)
        throw new ApiFailure(
          asked.reason === "terminal" ? "conflict" : "unavailable",
          asked.message,
        );
      return c.json({ job: jobView(asked.job), cancelling: true }, 202);
    };
    if (LEASED_STATUSES.has(job.status)) return requestCancel();
    const event: AdvanceEvent = { type: "cancelled" };
    const cancelled = await scheduler.advance(job.id, event, principal, {
      outcome: {
        reason: "cancelled",
        message: `cancelled by ${principal.canonicalId}${reason ? `: ${reason}` : ""}`,
      },
    });
    if (!cancelled.ok) {
      // The job took the lease meanwhile: ask its workflow to stop the runner.
      if (cancelled.reason === "leased") return requestCancel();
      throw new ApiFailure(
        cancelled.reason === "terminal" ? "conflict" : "unavailable",
        cancelled.message,
      );
    }
    try {
      await orchestrator.stop(
        { jobId: job.id },
        `cancelled by ${principal.canonicalId}`,
      );
    } catch (error) {
      // The job is cancelled; its workflow notices at its next step and ends.
      options.logger?.warn("workflow stop failed", {
        jobId: job.id,
        class: error instanceof Error ? error.name : "unknown",
      });
    }
    return c.json({ job: jobView(cancelled.job), cancelling: false }, 200);
  });

  app.post("/v1/stacks/:stack/unlock", async (c) => {
    const auth = await authenticated(c);
    const name = c.req.param("stack");
    allow(auth, name, "stack:unlock");
    const stack = stackOf(name);
    await readJson(c, reasonRequestSchema, true);
    recent(auth, "unlock");
    const unlocked = await scheduler.requestUnlock(
      stack,
      snapshotOf(auth),
      Math.min(
        options.unlockTimeoutMs ?? DEFAULT_UNLOCK_TIMEOUT_MS,
        stack.maxTimeoutMs,
      ),
    );
    if (!unlocked.ok)
      throw new ApiFailure(
        unlocked.reason === "contended" ? "unavailable" : "conflict",
        unlocked.message,
      );
    await startWorkflow(unlocked.job, false);
    return c.json({ job: jobView(unlocked.job) }, 201);
  });

  async function planOf(auth: Authentication, id: string, scope: Scope) {
    const plan = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)
      ? await store.getPlan(id)
      : null;
    if (!plan) throw new ApiFailure("not-found", `no plan ${id}`);
    allow(auth, plan.stack, scope);
    const job = await store.getJob(plan.jobId);
    if (!job) throw new ApiFailure("not-found", `no job for plan ${id}`);
    return { plan, job };
  }

  async function evaluate(
    plan: PlanRecord,
    job: JobRecord,
    stack: StackEntryView,
  ) {
    if (stack.approval === "none") return undefined;
    const decisions = await store.listDecisions(plan.id);
    return {
      decisions,
      evaluation: evaluateApproval({
        policy: stack.approval,
        plan,
        decisions,
        requester: job.requester.canonicalId,
        ...(job.gate ? { gate: job.gate } : {}),
        now: options.clock.now(),
      }),
    };
  }

  app.get("/v1/plans/:planId/approval", async (c) => {
    const auth = await authenticated(c);
    const { plan, job } = await planOf(
      auth,
      c.req.param("planId"),
      "stack:read",
    );
    const stack = stackOf(plan.stack);
    const evaluated = await evaluate(plan, job, stack);
    const decisions =
      evaluated?.decisions ?? (await store.listDecisions(plan.id));
    const current = planIsCurrent(plan, await store.getStackState(plan.stack));
    // What the caller may decide on, so a client offers only those obligations.
    const policy = stack.approval;
    const eligible =
      policy === "none"
        ? undefined
        : authorize(auth.access, plan.stack, "plan:approve")
          ? policy.stages.flatMap((stage) =>
              stage.obligations
                .filter(
                  (o) =>
                    eligibleForObligation(
                      policy,
                      o,
                      snapshotOf(auth),
                      job.requester.canonicalId,
                    ).ok,
                )
                .map((o) => o.id),
            )
          : [];
    return c.json({
      plan: {
        id: plan.id,
        stack: plan.stack,
        jobId: plan.jobId,
        state: plan.state,
        current,
        sha256: plan.sha256,
        ...(plan.sha === undefined ? {} : { sha: plan.sha }),
        fingerprint: plan.fingerprint,
        obligationFingerprints: { ...plan.obligationFingerprints },
        ...(plan.requiredObligations
          ? { requiredObligations: [...plan.requiredObligations] }
          : {}),
      },
      job: jobView(job),
      ...(evaluated
        ? { evaluation: evaluationView(evaluated.evaluation) }
        : {}),
      decisions: decisions.map(decisionView),
      ...(eligible ? { eligibleObligations: eligible } : {}),
      credentials: await slotViews(plan, stack),
    });
  });

  async function slotViews(
    plan: PlanRecord,
    stack: StackEntryView,
  ): Promise<CredentialSlotView[]> {
    const now = options.clock.now();
    return Promise.all(
      stack.credentials.slots.map(async (slot) =>
        credentialSlotView(
          slot,
          await store.getCredential(plan.id, slot.id, now),
        ),
      ),
    );
  }

  /** Resume a gate's stored wait so it evaluates again (a used or unknown token is ignored). */
  async function resumeGate(jobId: string, outcome: Record<string, string>) {
    const current = await store.getJob(jobId);
    if (current?.gate?.token)
      try {
        await orchestrator.resume({
          jobId,
          token: current.gate.token,
          outcome,
        });
      } catch (error) {
        options.logger?.warn("gate resume failed", {
          jobId,
          class: error instanceof Error ? error.name : "unknown",
        });
      }
    return current;
  }

  /**
   * Validate, encrypt and store lent credentials for one slot (S8): the route's and a drop code
   * redemption's common path. A drop code is used up in the same transaction.
   */
  async function lend(input: {
    plan: PlanRecord;
    job: JobRecord;
    stack: StackEntryView;
    slot: CredentialSlot;
    principal: PrincipalSnapshot;
    credentials: z.output<typeof supplyCredentialsRequestSchema>["credentials"];
    dropCodeId?: string;
  }): Promise<CredentialSlotView> {
    const { plan, job, stack, slot, principal, credentials, dropCodeId } =
      input;
    if (!options.verifier || !options.vault)
      throw new ApiFailure(
        "unsupported",
        "this deployment cannot verify lent credentials (no STS verifier)",
        [{ path: "slot", message: "credential supply is not configured" }],
      );
    if (
      job.status !== "AWAITING_APPROVAL" &&
      job.status !== "AWAITING_CREDENTIALS"
    )
      throw new ApiFailure(
        "conflict",
        `plan ${plan.id} takes no credentials: its job is ${job.status}`,
      );
    if (!planIsCurrent(plan, await store.getStackState(plan.stack)))
      throw new ApiFailure("conflict", `plan ${plan.id} is stale`);
    const ineligible = supplierIssues({
      slot,
      policy: stack.approval,
      principal,
      requester: job.requester.canonicalId,
    });
    if (ineligible.length)
      throw new ApiFailure(
        "forbidden",
        "the principal may not supply this slot",
        ineligible.map((message) => ({ path: "slot", message })),
      );
    const now = options.clock.now();
    const expiresAt = Date.parse(credentials.expiration);
    const expiry = expiryIssue(slot, expiresAt, now);
    if (expiry)
      throw new ApiFailure("invalid", "the credentials do not last", [
        { path: "credentials.expiration", message: expiry },
      ]);
    const region = stack.target.region;
    const refused = (what: string, error: unknown): never => {
      if (error instanceof CredentialVerificationError)
        throw new ApiFailure(
          "invalid",
          `the credentials were refused: ${what} (${error.code})`,
          [{ path: "credentials", message: `${what} failed: ${error.code}` }],
        );
      throw error;
    };
    let identity: { account: string; arn: string };
    try {
      identity = await options.verifier.callerIdentity(credentials, region);
    } catch (error) {
      return refused("sts:GetCallerIdentity", error);
    }
    if (identity.account !== slot.accountId)
      throw new ApiFailure(
        "invalid",
        "the credentials are of another account",
        [
          {
            path: "credentials",
            message: `the caller is in account ${identity.account}, not slot ${slot.id}'s ${slot.accountId}`,
          },
        ],
      );
    const bound = boundPrincipal(slot.principalBinding, identity.arn);
    if (!bound.ok || bound.canonicalId !== principal.canonicalId)
      throw new ApiFailure(
        "forbidden",
        "the credentials are not the approver's own",
        [
          {
            path: "credentials",
            message: bound.ok
              ? `the caller ${identity.arn} is ${bound.canonicalId}, not ${principal.canonicalId}`
              : bound.reason,
          },
        ],
      );
    if (slot.mode === "assume")
      try {
        await options.verifier.assumeRole(credentials, {
          region,
          roleArn: slot.roleArn as string,
          sessionName: stsSessionName(`seifert-check-${plan.id}`),
          sourceIdentity: await sourceIdentityFor(principal.canonicalId),
          tags: sessionTags({
            jobId: plan.jobId,
            stack: plan.stack,
            planId: plan.id,
          }),
          durationSeconds: 900,
        });
      } catch (error) {
        return refused(`sts:AssumeRole into ${slot.roleArn}`, error);
      }
    const context = credentialsContext({
      planJobId: plan.jobId,
      planId: plan.id,
      slot: slot.id,
      principal: principal.canonicalId,
    });
    const record: CredentialRecord = {
      planId: plan.id,
      slot: slot.id,
      planJobId: plan.jobId,
      ciphertext: await options.vault.encrypt(
        new TextEncoder().encode(JSON.stringify(credentials)),
        context,
      ),
      principal,
      callerArn: identity.arn,
      mode: slot.mode,
      accountId: slot.accountId,
      suppliedAt: now,
      expiresAt,
    };
    const stored = await scheduler.supplyCredentials(
      record,
      dropCodeId ? { dropCodeId } : {},
    );
    if (!stored.ok)
      throw new ApiFailure(
        stored.reason === "contended"
          ? "unavailable"
          : stored.reason === "drop-code-used"
            ? "forbidden"
            : stored.reason === "missing"
              ? "not-found"
              : "conflict",
        stored.message,
      );
    await resumeGate(job.id, { credentials: slot.id });
    return credentialSlotView(slot, record);
  }

  app.post("/v1/plans/:planId/credentials", async (c) => {
    const auth = await authenticated(c);
    const { plan, job } = await planOf(
      auth,
      c.req.param("planId"),
      "credentials:supply",
    );
    const request = await readJson(c, supplyCredentialsRequestSchema);
    const stack = stackOf(plan.stack);
    const slot = stack.credentials.slots.find((s) => s.id === request.slot);
    if (!slot)
      throw new ApiFailure("invalid", `stack ${plan.stack} has no such slot`, [
        { path: "slot", message: `not a slot of stack ${plan.stack}` },
      ]);
    const credential = await lend({
      plan,
      job,
      stack,
      slot,
      principal: snapshotOf(auth),
      credentials: request.credentials,
    });
    return c.json({ credential }, 201);
  });

  app.post("/v1/plans/:planId/decisions", async (c) => {
    const auth = await authenticated(c);
    const { plan, job } = await planOf(
      auth,
      c.req.param("planId"),
      "plan:approve",
    );
    const request = await readJson(c, decisionRequestSchema);
    if (request.decision !== "withdraw") recent(auth, request.decision);
    const stack = stackOf(plan.stack);
    if (stack.approval === "none")
      throw new ApiFailure(
        "conflict",
        `stack ${plan.stack} has approval: none; its plans need no decisions`,
      );
    if (job.status !== "AWAITING_APPROVAL")
      throw new ApiFailure(
        "conflict",
        job.status === "PLANNED"
          ? `plan ${plan.id}'s approval gate has not opened yet`
          : `plan ${plan.id} no longer takes decisions: its job is ${job.status}${request.decision === "withdraw" && job.status === "ARMED" ? " (withdrawal ends when the plan is armed)" : ""}`,
      );
    if (!planIsCurrent(plan, await store.getStackState(plan.stack)))
      throw new ApiFailure("conflict", `plan ${plan.id} is stale`);
    const mismatch: Issue[] = [];
    if (request.planSha256 !== plan.sha256)
      mismatch.push({
        path: "planSha256",
        message: "is not the plan's hash: the plan changed since it was shown",
      });
    for (const [i, id] of request.obligations.entries()) {
      const shown = Object.hasOwn(request.fingerprints, id)
        ? request.fingerprints[id]
        : undefined;
      if (
        shown === undefined ||
        shown !== (plan.obligationFingerprints[id] ?? null)
      )
        mismatch.push({
          path: `fingerprints.${id}`,
          message: `obligations.${i}: the fingerprint shown is not the plan's`,
        });
    }
    if (mismatch.length)
      throw new ApiFailure(
        "conflict",
        "the decision is not bound to this plan's hash and fingerprints",
        mismatch,
      );
    const principal = snapshotOf(auth);
    const evaluated = await evaluate(plan, job, stack);
    const issues = decisionIssues({
      policy: stack.approval,
      plan,
      decisions: evaluated?.decisions ?? [],
      requester: job.requester.canonicalId,
      ...(job.gate ? { gate: job.gate } : {}),
      now: options.clock.now(),
      principal,
      decision: request.decision,
      obligations: request.obligations,
    });
    if (issues.length)
      throw new ApiFailure(
        issues.some((i) => i.ineligible) ? "forbidden" : "conflict",
        "the decision is not allowed",
        issues.map(({ path, message }) => ({ path, message })),
      );
    const digest = await sha256Hex(
      canonicalJson({ planId: plan.id, ...request }),
    );
    const keyHeader = c.req.header(IDEMPOTENCY_HEADER);
    let decisionId = `d${crypto.randomUUID().replaceAll("-", "")}`;
    if (keyHeader !== undefined) {
      const key = idempotencyKeySchema.safeParse(keyHeader);
      if (!key.success)
        throw new ApiFailure(
          "invalid",
          "the Idempotency-Key header is malformed",
        );
      decisionId = `d${(
        await sha256Hex(
          `seifert-decision-v1\0${principal.canonicalId}\0${plan.id}\0${key.data}`,
        )
      ).slice(0, 40)}`;
    }
    const decision: DecisionRecord = {
      id: decisionId,
      planId: plan.id,
      stack: plan.stack,
      at: options.clock.now(),
      decision: request.decision,
      obligationIds: [...request.obligations],
      principal,
      planSha256: plan.sha256,
      fingerprints: Object.fromEntries(
        request.obligations
          .filter((id) => plan.obligationFingerprints[id] !== undefined)
          .map((id) => [id, plan.obligationFingerprints[id] as string]),
      ),
      ...(request.comment === undefined ? {} : { comment: request.comment }),
      idempotency: { request: digest },
    };
    const recorded = await scheduler.recordDecision(decision, plan.version);
    let status: 200 | 201 = 201;
    let result = decision;
    if (!recorded.ok) {
      if (recorded.reason !== "exists")
        throw new ApiFailure("conflict", recorded.message);
      if (
        recorded.decision.idempotency?.request !== digest ||
        recorded.decision.principal.canonicalId !== principal.canonicalId
      )
        throw new ApiFailure(
          "idempotency-key-reused",
          "the Idempotency-Key was used for a different decision",
        );
      status = 200;
      result = recorded.decision;
    }
    // The gate re-evaluates when resumed; one that moved on already answers conflict or
    // not-found, and one whose token is not stored yet finds the decision itself (GateWait).
    const current = await resumeGate(job.id, { decision: result.id });
    const after = await evaluate(plan, current ?? job, stack);
    return c.json(
      {
        decision: decisionView(result),
        evaluation: evaluationView(
          (after as { evaluation: ApprovalEvaluation }).evaluation,
        ),
      },
      status,
    );
  });

  // ---- S10: the views the dashboard reads, and drop codes ----

  /** The registry's stacks the principal may read with `scope`, in name order. */
  function readable(
    auth: Authentication,
    scope: Scope = "stack:read",
  ): string[] {
    const names = options.stackNames?.() ?? [];
    return [...names]
      .filter((name) => authorize(auth.access, name, scope))
      .sort();
  }
  function cursorOf(c: Context, name: string): number {
    const raw = c.req.query(name);
    if (raw === undefined) return 0;
    if (!/^\d{1,9}$/.test(raw))
      throw new ApiFailure("invalid", `${name} must be a whole number`, [
        { path: name, message: "a whole number" },
      ]);
    return Number(raw);
  }
  function needBlob(): BlobStore {
    if (!options.blob)
      throw new ApiFailure(
        "unavailable",
        "this entry point cannot read plans and logs (no blob store)",
      );
    return options.blob;
  }

  async function stackSummary(stack: StackEntryView) {
    const [lease, state, queue, plans] = await Promise.all([
      store.getLease(stack.name),
      store.getStackState(stack.name),
      store.listQueue(stack.name),
      store.listValidPlans(stack.name),
    ]);
    return {
      name: stack.name,
      executor: stack.executor,
      approval:
        stack.approval === "none" ? ("none" as const) : ("policy" as const),
      slots: stack.credentials.slots.length,
      lease: lease?.holder
        ? { jobId: lease.holder.jobId, expiresAt: lease.holder.expiresAt }
        : null,
      ...(state?.attention
        ? {
            attention: {
              reason: state.attention.reason,
              since: state.attention.since,
              jobId: state.attention.jobId,
              ...(state.attention.unlockJobId
                ? { unlockJobId: state.attention.unlockJobId }
                : {}),
            },
          }
        : {}),
      queued: queue.length,
      validPlans: plans.length,
      ...(state?.excludedChanges
        ? { excludedChanges: state.excludedChanges }
        : {}),
      ...(state?.lastAppliedSha
        ? { lastAppliedSha: state.lastAppliedSha }
        : {}),
      queueEntries: queue,
      planIds: plans,
    };
  }
  function summaryView(summary: Awaited<ReturnType<typeof stackSummary>>) {
    const { queueEntries: _q, planIds: _p, ...view } = summary;
    return view;
  }

  app.get("/v1/me", async (c) => {
    const auth = await authenticated(c);
    const { principal } = auth;
    const issue = options.recentAuth
      ? recentAuthIssue(
          principal,
          options.recentAuth,
          Math.floor(options.clock.now() / 1000),
        )
      : undefined;
    return c.json({
      principal: {
        canonicalId: principal.canonicalId,
        issuer: principal.issuer,
        kind: principal.kind,
        actor: principal.actor,
        ...(principal.resolvedClaims?.length
          ? { resolvedClaims: [...principal.resolvedClaims] }
          : {}),
      },
      stacks: readable(auth),
      recentAuth: {
        required: options.recentAuth !== undefined,
        ok: issue === undefined,
        ...(issue ? { message: issue } : {}),
        ...(options.recentAuth
          ? { maxAgeSec: options.recentAuth.maxAgeSec }
          : {}),
      },
    });
  });

  app.get("/v1/stacks", async (c) => {
    const auth = await authenticated(c);
    const stacks = await Promise.all(
      readable(auth).flatMap((name) => {
        const stack = options.stacks(name);
        return stack ? [stackSummary(stack).then(summaryView)] : [];
      }),
    );
    return c.json({ stacks });
  });

  app.get("/v1/stacks/:stack", async (c) => {
    const auth = await authenticated(c);
    const name = c.req.param("stack");
    allow(auth, name, "stack:read");
    const stack = stackOf(name);
    const summary = await stackSummary(stack);
    const queue = await Promise.all(
      summary.queueEntries.map(async (entry) => {
        const job = await store.getJob(entry.jobId);
        return {
          jobId: entry.jobId,
          kind: entry.kind,
          phase: entry.phase,
          enqueuedAt: entry.enqueuedAt,
          ...(job
            ? { status: job.status, requester: job.requester.canonicalId }
            : {}),
        };
      }),
    );
    const plans = (
      await Promise.all(
        summary.planIds.slice(0, 100).map(async (id) => {
          const plan = await store.getPlan(id);
          const job = plan ? await store.getJob(plan.jobId) : null;
          return plan && job
            ? [
                {
                  id: plan.id,
                  jobId: plan.jobId,
                  status: job.status,
                  createdAt: plan.createdAt,
                  ...(plan.sha === undefined ? {} : { sha: plan.sha }),
                  ...(plan.summary === undefined
                    ? {}
                    : { summary: plan.summary }),
                },
              ]
            : [];
        }),
      )
    )
      .flat()
      .sort((a, b) => b.createdAt - a.createdAt);
    return c.json({
      stack: summaryView(summary),
      queue,
      plans,
      config: JSON.parse(JSON.stringify(stack)) as JsonValue,
    });
  });

  app.get("/v1/stacks/:stack/audit", async (c) => {
    const auth = await authenticated(c);
    const name = c.req.param("stack");
    allow(auth, name, "stack:read");
    stackOf(name);
    const after = c.req.query("after");
    if (after !== undefined && !AUDIT_CURSOR.test(after))
      throw new ApiFailure("invalid", "after is not an audit cursor", [
        { path: "after", message: "a cursor from a previous page" },
      ]);
    const page = await store.listAudit(name, {
      ...(after === undefined ? {} : { after }),
      limit: 100,
    });
    return c.json({
      events: page.events.map((event) => ({
        id: event.id,
        at: event.at,
        type: event.type,
        principal: {
          canonicalId: event.principal.canonicalId,
          issuer: event.principal.issuer,
          actor: event.principal.actor,
          ...(event.principal.resolvedClaims?.length
            ? { resolvedClaims: [...event.principal.resolvedClaims] }
            : {}),
        },
        ...(event.jobId ? { jobId: event.jobId } : {}),
        ...(event.planId ? { planId: event.planId } : {}),
        ...(event.data === undefined ? {} : { data: event.data }),
      })),
      ...(page.next ? { next: page.next } : {}),
    });
  });

  app.get("/v1/plans/:planId", async (c) => {
    const auth = await authenticated(c);
    const { plan, job } = await planOf(
      auth,
      c.req.param("planId"),
      "stack:read",
    );
    const stack = stackOf(plan.stack);
    const current = planIsCurrent(plan, await store.getStackState(plan.stack));
    // What the run saw (BeforeRun's snapshot of the registry entry), else the entry now.
    const seen = (job.run?.stack ?? stack) as Partial<StackEntryView>;
    const clone = (value: unknown) =>
      value === undefined
        ? undefined
        : (JSON.parse(JSON.stringify(value)) as JsonValue);
    return c.json({
      plan: {
        id: plan.id,
        stack: plan.stack,
        jobId: plan.jobId,
        state: plan.state,
        current,
        createdAt: plan.createdAt,
        sha256: plan.sha256,
        ...(plan.sha === undefined ? {} : { sha: plan.sha }),
        ...(plan.source ? { source: clone(plan.source) } : {}),
        ...(plan.summary === undefined ? {} : { summary: plan.summary }),
        ...(plan.obligationChanges
          ? { obligationChanges: structuredClone(plan.obligationChanges) }
          : {}),
        ...(plan.requiredObligations
          ? { requiredObligations: [...plan.requiredObligations] }
          : {}),
      },
      job: jobView(job),
      policy: {
        approval: clone(stack.approval) as JsonValue,
        obligationScopes: (plan.obligationScopes ?? []).map((o) => ({
          id: o.id,
          scope: o.scope,
        })),
        credentials: clone(stack.credentials) as JsonValue,
        ...(seen.preconditions
          ? { preconditions: clone(seen.preconditions) }
          : {}),
        ...(seen.providers ? { providers: clone(seen.providers) } : {}),
        ...(seen.provisioners
          ? { provisioners: clone(seen.provisioners) }
          : {}),
      },
    });
  });

  /** The plan JSON is bounded: a larger one is refused, not cut. */
  const MAX_PLAN_JSON_BYTES = 64 * 1024 * 1024;
  /** A page's changes stay well under the ALB's 1 MB Lambda response limit. */
  const MAX_PAGE_BYTES = 400 * 1024;
  app.get("/v1/plans/:planId/changes", async (c) => {
    const auth = await authenticated(c);
    const { plan } = await planOf(auth, c.req.param("planId"), "stack:read");
    const after = cursorOf(c, "after");
    const object = await needBlob().get(planBlobKey(plan.id, "plan.json"), {
      maxBytes: MAX_PLAN_JSON_BYTES,
    });
    if (!object)
      throw new ApiFailure("not-found", `plan ${plan.id} has no plan JSON`);
    const text = await new Response(object.body).text();
    const parsed = parsePlan(JSON.parse(text));
    if (!parsed.ok)
      throw new ApiFailure(
        "unavailable",
        `plan ${plan.id}'s JSON does not parse`,
      );
    const all = planChangeViews(parsed.plan, plan.obligationChanges ?? {});
    const changes: ChangeView[] = [];
    let bytes = 0;
    let i = after;
    for (; i < all.length && changes.length < 200; i++) {
      const size = JSON.stringify(all[i]).length;
      if (changes.length && bytes + size > MAX_PAGE_BYTES) break;
      bytes += size;
      changes.push(all[i] as ChangeView);
    }
    return c.json({
      changes,
      total: all.length,
      ...(i < all.length ? { next: i } : {}),
    });
  });

  app.get("/v1/jobs/:jobId/progress", async (c) => {
    const auth = await authenticated(c);
    const job = await jobOf(auth, c.req.param("jobId"), "stack:read");
    const after = cursorOf(c, "after");
    const records = await store.readRunnerRecords(job.id);
    const progress = records.progress.slice(after, after + 500);
    return c.json({
      status: job.status,
      progress,
      next: after + progress.length,
      done:
        TERMINAL_STATUSES.has(job.status) &&
        after + progress.length >= records.progress.length,
    });
  });

  const LOG_PAGE_BYTES = 256 * 1024;
  const MAX_LOG_BYTES = 64 * 1024 * 1024;
  app.get("/v1/jobs/:jobId/log", async (c) => {
    const auth = await authenticated(c);
    const job = await jobOf(auth, c.req.param("jobId"), "stack:read");
    const phase = c.req.query("phase") ?? job.phase;
    if (phase !== "plan" && phase !== "apply")
      throw new ApiFailure("invalid", "phase is plan or apply", [
        { path: "phase", message: "plan or apply" },
      ]);
    const offset = cursorOf(c, "offset");
    const object = await needBlob().get(
      jobBlobKey(job.id, `${phase}-terraform.log`),
      {
        maxBytes: MAX_LOG_BYTES,
      },
    );
    if (!object)
      return c.json({ phase, available: false, offset: 0, text: "", size: 0 });
    const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
    let end = Math.min(bytes.length, offset + LOG_PAGE_BYTES);
    // Never split a UTF-8 sequence: back off to a character boundary.
    while (
      end < bytes.length &&
      end > offset &&
      ((bytes[end] as number) & 0xc0) === 0x80
    )
      end--;
    const text = new TextDecoder().decode(
      bytes.subarray(Math.min(offset, bytes.length), end),
    );
    return c.json({
      phase,
      available: true,
      offset,
      text,
      size: bytes.length,
      ...(end < bytes.length ? { next: end } : {}),
    });
  });

  app.get("/v1/me/queue", async (c) => {
    const auth = await authenticated(c);
    const principal = snapshotOf(auth);
    const now = options.clock.now();
    const approvals: unknown[] = [];
    const credentials: unknown[] = [];
    const jobs: unknown[] = [];
    for (const name of readable(auth).slice(0, 200)) {
      const stack = options.stacks(name);
      if (!stack) continue;
      const [planIds, queue] = await Promise.all([
        store.listValidPlans(name),
        store.listQueue(name),
      ]);
      for (const entry of queue) {
        const job = await store.getJob(entry.jobId);
        if (job?.requester.canonicalId === principal.canonicalId)
          jobs.push({
            stack: name,
            jobId: job.id,
            kind: job.kind,
            status: job.status,
            enqueuedAt: entry.enqueuedAt,
          });
      }
      for (const id of planIds.slice(0, 100)) {
        const plan = await store.getPlan(id);
        const job = plan ? await store.getJob(plan.jobId) : null;
        if (!plan || !job) continue;
        if (
          job.status === "AWAITING_APPROVAL" &&
          stack.approval !== "none" &&
          authorize(auth.access, name, "plan:approve")
        ) {
          const decisions = await store.listDecisions(plan.id);
          const input = {
            policy: stack.approval,
            plan,
            decisions,
            requester: job.requester.canonicalId,
            ...(job.gate ? { gate: job.gate } : {}),
            now,
          };
          const evaluation = evaluateApproval(input);
          const open = evaluation.stages
            .flatMap((st) => st.obligations)
            .filter((o) => o.applies && !o.met)
            .map((o) => o.id)
            .filter(
              (id) =>
                decisionIssues({
                  ...input,
                  principal,
                  decision: "approve",
                  obligations: [id],
                }).length === 0,
            );
          if (open.length)
            approvals.push({
              stack: name,
              planId: plan.id,
              jobId: job.id,
              obligations: open,
              tier: evaluation.tier,
              since: job.gate?.openedAt ?? job.updatedAt,
            });
        }
        if (
          (job.status === "AWAITING_APPROVAL" ||
            job.status === "AWAITING_CREDENTIALS") &&
          authorize(auth.access, name, "credentials:supply")
        )
          for (const slot of stack.credentials.slots) {
            if (await store.getCredential(plan.id, slot.id, now)) continue;
            if (
              supplierIssues({
                slot,
                policy: stack.approval,
                principal,
                requester: job.requester.canonicalId,
              }).length === 0
            )
              credentials.push({
                stack: name,
                planId: plan.id,
                jobId: job.id,
                slot: slot.id,
              });
          }
      }
    }
    return c.json({ approvals, credentials, jobs });
  });

  const DROP_CODE_TTL_MS = 10 * 60_000;
  if (entry === "dashboard")
    app.post("/v1/plans/:planId/drop-codes", async (c) => {
      const auth = await authenticated(c);
      const { plan, job } = await planOf(
        auth,
        c.req.param("planId"),
        "credentials:supply",
      );
      const request = await readJson(c, dropCodeRequestSchema);
      const stack = stackOf(plan.stack);
      const slot = stack.credentials.slots.find((s) => s.id === request.slot);
      if (!slot)
        throw new ApiFailure(
          "invalid",
          `stack ${plan.stack} has no such slot`,
          [{ path: "slot", message: `not a slot of stack ${plan.stack}` }],
        );
      if (
        job.status !== "AWAITING_APPROVAL" &&
        job.status !== "AWAITING_CREDENTIALS"
      )
        throw new ApiFailure(
          "conflict",
          `plan ${plan.id} takes no credentials: its job is ${job.status}`,
        );
      const principal = snapshotOf(auth);
      const ineligible = supplierIssues({
        slot,
        policy: stack.approval,
        principal,
        requester: job.requester.canonicalId,
      });
      if (ineligible.length)
        throw new ApiFailure(
          "forbidden",
          "the principal may not supply this slot",
          ineligible.map((message) => ({ path: "slot", message })),
        );
      const raw = crypto.getRandomValues(new Uint8Array(24));
      const code = `sdc_${btoa(String.fromCharCode(...raw))
        .replaceAll("+", "-")
        .replaceAll("/", "_")}`;
      const now = options.clock.now();
      const expiresAt = now + (options.dropCodeTtlMs ?? DROP_CODE_TTL_MS);
      const issued = await scheduler.issueDropCode({
        id: await sha256Hex(code),
        planId: plan.id,
        slot: slot.id,
        planJobId: plan.jobId,
        stack: plan.stack,
        principal,
        issuedAt: now,
        expiresAt,
      });
      if (!issued.ok)
        throw new ApiFailure(
          issued.reason === "contended" ? "unavailable" : "conflict",
          issued.message,
        );
      c.header("cache-control", "no-store");
      return c.json(
        {
          code,
          planId: plan.id,
          slot: slot.id,
          expiresAt,
          command: `seifert lend --drop-code ${code}`,
        },
        201,
      );
    });

  if (entry === "api") {
    /**
     * S11a: a managed reviewer's verdict, a compact JWS it signed. No Bearer token: the signature
     * and the attempt's secret key are the authentication. Unknown attempts get one answer (404)
     * and record nothing; a second delivery is 409; a known attempt's verdict is recorded as the
     * reviewer's decision, or as the abstention its checks came to (202 either way).
     */
    app.post("/v1/plans/:planId/reviews/:reviewer", async (c) => {
      if (c.req.header("authorization") !== undefined)
        throw new ApiFailure(
          "invalid",
          "a verdict carries no Authorization header: its signature authenticates it",
        );
      const request = await readJson(c, verdictDeliverySchema);
      const reviewer = c.req.param("reviewer");
      const keys = Object.hasOwn(options.reviewerKeys ?? {}, reviewer)
        ? options.reviewerKeys?.[reviewer]
        : undefined;
      const result = await acceptVerdict(
        { store, scheduler, clock: options.clock, stacks: options.stacks },
        {
          planId: c.req.param("planId"),
          reviewer,
          jws: request.verdict,
          keys,
        },
      );
      if (result.status === "unknown")
        throw new ApiFailure("not-found", "no such review attempt");
      if (result.status === "decided")
        throw new ApiFailure(
          "conflict",
          "the reviewer has a decision on this plan already",
        );
      if (result.status === "closed")
        throw new ApiFailure("conflict", result.message);
      await resumeGate(result.job.id, { reason: "verdict" });
      return c.json(
        {
          decision: result.outcome.verdict.decision,
          ...(result.outcome.abstain
            ? { abstain: { reason: result.outcome.abstain.reason } }
            : {}),
        },
        202,
      );
    });

    /** S11a: the signer's public keys, which reviewers verify Seifert's requests with. */
    app.get("/v1/keys", (c) => {
      if (!options.signerJwks)
        throw new ApiFailure("not-found", "this deployment has no signer");
      c.header("cache-control", "public, max-age=300");
      return c.json({ keys: options.signerJwks.keys });
    });
  }

  if (entry === "api")
    app.post("/v1/drop-codes/redeem", async (c) => {
      // No Bearer token: the code is the credential, and the lent credentials must bind to the
      // principal it was issued to. A Bearer token or a proxy assertion here is refused rather
      // than ignored, so nobody mistakes what authenticated the request.
      const authorization = c.req.header("authorization");
      if (authorization !== undefined)
        throw new ApiFailure(
          "invalid",
          "a drop code redemption carries no Authorization header: the code authenticates it",
        );
      const request = await readJson(c, redeemDropCodeRequestSchema);
      const now = options.clock.now();
      const id = await sha256Hex(request.code);
      const code = await store.getDropCode(id, now);
      // One answer for unknown, expired and used codes.
      const refused = () =>
        new ApiFailure(
          "forbidden",
          "the drop code is unknown, used or expired",
        );
      if (!code) throw refused();
      const plan = await store.getPlan(code.planId);
      const job = plan ? await store.getJob(plan.jobId) : null;
      if (!plan || !job || job.id !== code.planJobId) throw refused();
      const stack = stackOf(plan.stack);
      const slot = stack.credentials.slots.find((s) => s.id === code.slot);
      if (!slot) throw refused();
      const credential = await lend({
        plan,
        job,
        stack,
        slot,
        principal: code.principal,
        credentials: request.credentials,
        dropCodeId: id,
      });
      return c.json({ credential }, 201);
    });

  return app;
}
