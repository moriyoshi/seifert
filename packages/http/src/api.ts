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
 *   evaluator's result) and its decisions.
 * - `POST /v1/plans/{planId}/decisions` (`plan:approve`): approve, reject or withdraw obligations
 *   of a plan waiting for approval, bound to the plan hash and fingerprints the approver saw;
 *   eligibility, separation of duties and stage rules are the evaluator's (`decisionIssues`). The
 *   decision is written conditionally on the plan record, and its gate's wait is resumed.
 *   Approvals are given here (and through the CLI) only: notifications are outbound.
 * - `POST /v1/plans/{planId}/credentials` (`credentials:supply`, S8): lend temporary credentials
 *   to one of the plan's slots, while its job awaits approval or credentials. They are validated
 *   (`CredentialVerifier`: the caller identity in the slot's account, the principal binding, a
 *   trial `AssumeRole` in assume mode, the expiry), encrypted (`credentialsContext`: the API can
 *   encrypt, never decrypt) and stored; the gate's wait is resumed. TODO(S10): dashboard drop
 *   codes that the CLI redeems (and opt-in pasting), so secrets never pass through the browser.
 *
 * Errors name the reason (`errorResponseSchema`); `403` when no grant allows the request.
 */
import {
  type AdvanceEvent,
  type ApprovalEvaluation,
  authorize,
  boundPrincipal,
  type Clock,
  type CredentialRecord,
  type CredentialSlot,
  CredentialVerificationError,
  type CredentialVerifier,
  credentialsContext,
  type DecisionRecord,
  decisionIssues,
  evaluateApproval,
  expiryIssue,
  type JobRecord,
  type JsonValue,
  LEASED_STATUSES,
  type Logger,
  type Orchestrator,
  type PlanRecord,
  type PrincipalSnapshot,
  parseDuration,
  planIsCurrent,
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
} from "@moriyoshi/seifert-core";
import { type Context, Hono } from "hono";
import type { z } from "zod";
import {
  type ApiErrorCode,
  type CredentialSlotView,
  type DecisionView,
  decisionRequestSchema,
  IDEMPOTENCY_HEADER,
  idempotencyKeySchema,
  type JobView,
  reasonRequestSchema,
  submitJobRequestSchema,
  supplyCredentialsRequestSchema,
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
  /** Encrypts lent credentials (S8); the API's vault grant is encrypt only. */
  vault?: Vault;
  /** Validates lent credentials through STS (S8). Without it (and a vault) supplies are refused. */
  verifier?: CredentialVerifier;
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
    ...(job.gate
      ? {
          gate: { openedAt: job.gate.openedAt, stages: { ...job.gate.stages } },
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
    const now = options.clock.now();
    const expiresAt = Date.parse(request.credentials.expiration);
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
      identity = await options.verifier.callerIdentity(
        request.credentials,
        region,
      );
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
        await options.verifier.assumeRole(request.credentials, {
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
        new TextEncoder().encode(JSON.stringify(request.credentials)),
        context,
      ),
      principal,
      callerArn: identity.arn,
      mode: slot.mode,
      accountId: slot.accountId,
      suppliedAt: now,
      expiresAt,
    };
    const stored = await scheduler.supplyCredentials(record);
    if (!stored.ok)
      throw new ApiFailure(
        stored.reason === "contended"
          ? "unavailable"
          : stored.reason === "missing"
            ? "not-found"
            : "conflict",
        stored.message,
      );
    await resumeGate(job.id, { credentials: slot.id });
    return c.json({ credential: credentialSlotView(slot, record) }, 201);
  });

  app.post("/v1/plans/:planId/decisions", async (c) => {
    const auth = await authenticated(c);
    const { plan, job } = await planOf(
      auth,
      c.req.param("planId"),
      "plan:approve",
    );
    const request = await readJson(c, decisionRequestSchema);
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

  return app;
}
