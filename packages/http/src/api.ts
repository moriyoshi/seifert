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
 *
 * Errors name the reason (`errorResponseSchema`); `403` when no grant allows the request.
 */
import {
  type AdvanceEvent,
  authorize,
  type Clock,
  type JobRecord,
  type JsonValue,
  LEASED_STATUSES,
  type Logger,
  type Orchestrator,
  type PrincipalSnapshot,
  parseDuration,
  type Scheduler,
  type Scope,
  type StackEntryView,
  type Store,
  sourceShaAllowed,
  TERMINAL_STATUSES,
} from "@moriyoshi/seifert-core";
import { type Context, Hono } from "hono";
import type { z } from "zod";
import {
  type ApiErrorCode,
  IDEMPOTENCY_HEADER,
  idempotencyKeySchema,
  type JobView,
  reasonRequestSchema,
  submitJobRequestSchema,
} from "./api-schema.js";
import type { Authentication, AuthResult } from "./auth.js";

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
  logger?: Pick<Logger, "warn" | "error">;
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
  };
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
  contended: "unavailable",
};

export function createApiApp(options: ApiOptions): Hono {
  const app = new Hono();
  const { scheduler, store, orchestrator } = options;

  async function authenticated(c: Context): Promise<Authentication> {
    const result = await options.authenticate(c.req.raw);
    if (!result.ok)
      throw new ApiFailure(
        result.status === 403 ? "forbidden" : "unauthenticated",
        result.detail,
      );
    return result;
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
    const at = `stacks.${name}`;
    // TODO(S7): approval policies; TODO(S8): credential slots. Refused, never ignored.
    // Fail-closed: only `approval: none` runs before S7 (the registry requires the setting).
    if (stack.approval !== "none")
      throw new ApiFailure(
        "unsupported",
        "approval policies are not enforced until S7, so this stack cannot run jobs yet",
        [{ path: `${at}.approval`, message: "not supported until S7" }],
      );
    if (request.kind !== "plan" && stack.credentials.slots.length > 0)
      throw new ApiFailure(
        "unsupported",
        "approver-lent credentials are not supported until S8",
        [
          {
            path: `${at}.credentials.slots`,
            message: "not supported until S8",
          },
        ],
      );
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

  return app;
}
