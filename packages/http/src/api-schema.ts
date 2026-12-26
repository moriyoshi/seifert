/**
 * The Bearer-JWS API's request and response shapes (ARCHITECTURE.md, "Components" and
 * "Authorization"), in one place for the server (`api.ts`) and the CLI (`packages/cli/src/client.ts`). Requests are
 * strict: an unknown field is an error, never ignored.
 */
import { lentCredentialsSchema } from "@moriyoshi/seifert-core";
import { z } from "zod";

/** `Idempotency-Key`: a client-chosen key that makes a submission safe to retry. */
export const IDEMPOTENCY_HEADER = "idempotency-key";
export const idempotencyKeySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9._:-]{1,128}$/,
    "1 to 128 letters, digits, '.', '_', ':' or '-'",
  );

const jsonValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(jsonValue),
    z.record(z.string(), jsonValue),
  ]),
);

/** `POST /v1/stacks/{stack}/jobs`. */
export const submitJobRequestSchema = z.strictObject({
  kind: z.enum(["plan", "apply", "auto"]),
  /** GitHub sources: the fully qualified ref to plan (`refs/heads/<branch>`, `refs/tags/<tag>`). */
  ref: z.string().min(1).max(256).optional(),
  /** GitHub sources: a commit on `ref` to pin instead of its head. */
  sha: z
    .string()
    .regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i)
    .optional(),
  /** S3 sources: the archive's version, else its current one. */
  versionId: z.string().min(1).max(1024).optional(),
  /** For an apply: the plan to apply. */
  planId: z.string().min(1).max(128).optional(),
  /** Values for the stack's declared variables only. */
  variables: z.record(z.string(), jsonValue).optional(),
  /** At most the stack's `maxTimeout` (a registry duration: `30m`); the stack's by default. */
  timeout: z.string().min(2).max(16).optional(),
  /** Narrows the stack's `preconditions.allowedRefs`; may never widen it. */
  allowedRefs: z.array(z.string().min(1).max(256)).max(64).optional(),
  /** For a plan or auto job: an earlier plan of the stack whose approvals may carry over. */
  carryOverFrom: z.string().min(1).max(128).optional(),
  /** Job tags (a change ticket, say); a stack's `preconditions.requiredJobTags` must be set. */
  tags: z.record(z.string(), z.string()).optional(),
});
export type SubmitJobRequest = z.input<typeof submitJobRequestSchema>;

/** `POST /v1/jobs/{jobId}/cancel` and `POST /v1/stacks/{stack}/unlock`. */
export const reasonRequestSchema = z.strictObject({
  reason: z.string().max(1024).optional(),
});
export type ReasonRequest = z.input<typeof reasonRequestSchema>;

const principalViewSchema = z.strictObject({
  canonicalId: z.string(),
  issuer: z.string(),
  actor: z.string(),
});

/** A job as the API shows it (no runner inputs, no ciphertexts). */
export const jobViewSchema = z.strictObject({
  id: z.string(),
  stack: z.string(),
  kind: z.enum(["plan", "apply", "auto", "unlock"]),
  phase: z.enum(["plan", "apply"]),
  status: z.string(),
  version: z.number(),
  submittedAt: z.number(),
  updatedAt: z.number(),
  requester: principalViewSchema,
  sha: z.string().optional(),
  source: z.record(z.string(), jsonValue).optional(),
  planId: z.string().optional(),
  timeoutMs: z.number(),
  queueTimeoutMs: z.number(),
  deadline: z.number().optional(),
  variables: z.record(z.string(), jsonValue).optional(),
  replacedBy: z.string().optional(),
  outcome: z
    .strictObject({ reason: z.string(), message: z.string().optional() })
    .optional(),
  cancelRequested: z
    .strictObject({
      at: z.number(),
      by: z.string(),
      reason: z.string().optional(),
    })
    .optional(),
  /** The approval gate: when it and each stage opened (never its task token). */
  gate: z
    .strictObject({
      openedAt: z.number(),
      stages: z.record(z.string(), z.number()),
      /** Each managed review (S11a): asked, due, and when the reviewer took the request. */
      reviews: z
        .record(
          z.string(),
          z.strictObject({
            at: z.number(),
            expiresAt: z.number(),
            sentAt: z.number().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  carryOverFrom: z.string().optional(),
  tags: z.record(z.string(), z.string()).optional(),
  /** Credential slots: when the plan began waiting for them, and once armed their deadline. */
  credentials: z
    .strictObject({
      since: z.number().optional(),
      deadline: z.number().optional(),
      expiresAt: z.number().optional(),
    })
    .optional(),
});
export type JobView = z.output<typeof jobViewSchema>;

/**
 * `POST /v1/plans/{planId}/credentials` (`credentials:supply`, S8): temporary credentials for one
 * of the plan's slots. They are validated (STS caller identity in the slot's account, the
 * principal binding, a trial `AssumeRole` in assume mode, the expiry against `minRemaining`) and
 * encrypted by the vault; the API never returns them.
 */
export const supplyCredentialsRequestSchema = z.strictObject({
  slot: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  credentials: lentCredentialsSchema,
});
export type SupplyCredentialsRequest = z.input<
  typeof supplyCredentialsRequestSchema
>;

/** A slot of a plan as the API shows it: never the credentials, only who lent them and until when. */
export const credentialSlotViewSchema = z.strictObject({
  slot: z.string(),
  mode: z.enum(["assume", "direct"]),
  accountId: z.string(),
  minRemainingMs: z.number(),
  supplied: z.boolean(),
  principal: principalViewSchema.optional(),
  callerArn: z.string().optional(),
  suppliedAt: z.number().optional(),
  expiresAt: z.number().optional(),
});
export type CredentialSlotView = z.output<typeof credentialSlotViewSchema>;

export const supplyCredentialsResponseSchema = z.strictObject({
  credential: credentialSlotViewSchema,
});

/**
 * `POST /v1/plans/{planId}/decisions` (`plan:approve`). The decision is bound to what the approver
 * saw: the plan's hash and the fingerprint of every obligation it names; a stale or different plan
 * is refused (`409 plan-changed`).
 */
export const decisionRequestSchema = z.strictObject({
  decision: z.enum(["approve", "reject", "withdraw"]),
  obligations: z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/))
    .min(1)
    .max(32),
  planSha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** The fingerprint of each named obligation as displayed; one the plan lacks is `null`. */
  fingerprints: z.record(z.string(), z.string().max(256).nullable()),
  comment: z.string().max(2048).optional(),
});
export type DecisionRequest = z.input<typeof decisionRequestSchema>;

/** A managed reviewer's verdict on a decision (S11a): always an AI's, never a human's. */
export const reviewViewSchema = z.strictObject({
  reviewer: z.string(),
  risk: z.string(),
  rationale: z.string(),
  findings: z.array(
    z.strictObject({
      severity: z.string(),
      address: z.string().optional(),
      message: z.string(),
    }),
  ),
  abstain: z
    .strictObject({ reason: z.string(), detail: z.string().optional() })
    .optional(),
});

export const decisionViewSchema = z.strictObject({
  id: z.string(),
  planId: z.string(),
  at: z.number(),
  /** `abstain` only from a managed reviewer (S11a): recorded, never counted. */
  decision: z.enum(["approve", "reject", "withdraw", "abstain"]),
  obligations: z.array(z.string()),
  principal: principalViewSchema,
  comment: z.string().optional(),
  carriedFrom: z
    .strictObject({
      planId: z.string(),
      decisionId: z.string(),
      givenAt: z.number(),
    })
    .optional(),
  review: reviewViewSchema.optional(),
});
export type DecisionView = z.output<typeof decisionViewSchema>;

const obligationStatusSchema = z.strictObject({
  id: z.string(),
  stage: z.string(),
  applies: z.boolean(),
  dropped: z.enum(["no-changes", "stage-not-applicable"]).optional(),
  changes: z.array(z.string()).optional(),
  fingerprint: z.string().optional(),
  met: z.boolean(),
  approvals: z.array(
    z.strictObject({
      decisionId: z.string(),
      canonicalId: z.string(),
      actor: z.string(),
      givenAt: z.number(),
      carriedFrom: z
        .strictObject({ planId: z.string(), decisionId: z.string() })
        .optional(),
    }),
  ),
  rejections: z.array(
    z.strictObject({ decisionId: z.string(), canonicalId: z.string() }),
  ),
  minWaitUntil: z.number().optional(),
});

/** The evaluator's result as the API shows it (`ApprovalEvaluation`). */
export const evaluationViewSchema = z.strictObject({
  state: z.enum([
    "pending",
    "met",
    "rejected",
    "unmeetable",
    "expired",
    "blocked",
  ]),
  tier: z.string(),
  destructive: z.boolean(),
  humanRequired: z.boolean(),
  openNext: z.string().optional(),
  rejectedBy: z
    .strictObject({
      decisionId: z.string(),
      canonicalId: z.string(),
      obligation: z.string(),
    })
    .optional(),
  unmeetable: z
    .strictObject({ obligation: z.string(), reviewers: z.array(z.string()) })
    .optional(),
  expiredBy: z.string().optional(),
  unknownRequired: z.array(z.string()).optional(),
  expiresAt: z.number().optional(),
  wakeAt: z.number().optional(),
  stages: z.array(
    z.strictObject({
      name: z.string(),
      applies: z.boolean(),
      openedAt: z.number().optional(),
      met: z.boolean(),
      acceptEarly: z.boolean(),
      timeoutAt: z.number().optional(),
      minWaitUntil: z.number().optional(),
      obligations: z.array(obligationStatusSchema),
    }),
  ),
});

/** `GET /v1/plans/{planId}/approval` (`stack:read`): the obligation matrix and the decisions. */
export const approvalResponseSchema = z.strictObject({
  plan: z.strictObject({
    id: z.string(),
    stack: z.string(),
    jobId: z.string(),
    state: z.string(),
    current: z.boolean(),
    sha256: z.string(),
    sha: z.string().optional(),
    fingerprint: z.string(),
    obligationFingerprints: z.record(z.string(), z.string()),
    requiredObligations: z.array(z.string()).optional(),
  }),
  job: jobViewSchema,
  /** Absent for a stack with `approval: none`. */
  evaluation: evaluationViewSchema.optional(),
  decisions: z.array(decisionViewSchema),
  /**
   * The obligations the caller may decide on (`plan:approve` and the obligation's eligibility:
   * separation of duties, actors, reviewers, grants), whether or not they apply to this plan.
   * Absent for a stack with `approval: none`.
   */
  eligibleObligations: z.array(z.string()).optional(),
  /** The stack's credential slots and what each holds (none without slots). */
  credentials: z.array(credentialSlotViewSchema),
});
export type ApprovalResponse = z.output<typeof approvalResponseSchema>;

/** `201` of a recorded decision, `200` of a replayed one. */
export const decisionResponseSchema = z.strictObject({
  decision: decisionViewSchema,
  evaluation: evaluationViewSchema,
});

export const runnerRecordsViewSchema = z.strictObject({
  progress: z.array(
    z.strictObject({ at: z.number(), step: z.string(), message: z.string() }),
  ),
  warnings: z.array(jsonValue),
  artifacts: z.array(
    z.strictObject({
      name: z.string(),
      sha256: z.string(),
      size: z.number(),
      location: z.string(),
    }),
  ),
  reports: z.partialRecord(
    z.enum(["plan", "apply"]),
    z.strictObject({
      at: z.number(),
      phase: z.enum(["plan", "apply"]),
      status: z.string(),
      lock: z
        .strictObject({ mayBeHeld: z.boolean(), id: z.string().optional() })
        .optional(),
      report: jsonValue,
    }),
  ),
});

/** `201` of a submission or an unlock, `200` of a replayed submission. */
export const jobResponseSchema = z.strictObject({ job: jobViewSchema });
/** `GET /v1/jobs/{jobId}`. */
export const jobDetailResponseSchema = z.strictObject({
  job: jobViewSchema,
  runner: runnerRecordsViewSchema,
});
/** `POST /v1/jobs/{jobId}/cancel`: `200` cancelled at once, `202` cancelling a running job. */
export const cancelResponseSchema = z.strictObject({
  job: jobViewSchema,
  cancelling: z.boolean(),
});
/** `GET /v1/stacks/{stack}/queue`. */
export const queueResponseSchema = z.strictObject({
  stack: z.string(),
  lease: z
    .strictObject({
      fencingToken: z.number(),
      holder: z
        .strictObject({
          jobId: z.string(),
          acquiredAt: z.number(),
          expiresAt: z.number(),
        })
        .optional(),
    })
    .nullable(),
  attention: z
    .strictObject({
      id: z.string(),
      since: z.number(),
      reason: z.string(),
      jobId: z.string(),
      lockId: z.string().optional(),
      unlockJobId: z.string().optional(),
    })
    .optional(),
  queue: z.array(
    z.strictObject({
      jobId: z.string(),
      kind: z.string(),
      phase: z.string(),
      enqueuedAt: z.number(),
      sha: z.string().optional(),
    }),
  ),
});

export const API_ERROR_CODES = [
  "unauthenticated",
  "forbidden",
  "not-found",
  "invalid",
  "unsupported",
  "conflict",
  "needs-attention",
  "idempotency-key-reused",
  "unavailable",
  "reauthentication-required",
  "csrf-required",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** Every error: a code, a message that names the reason, and the settings' paths when known. */
export const errorResponseSchema = z.strictObject({
  error: z.strictObject({
    code: z.enum(API_ERROR_CODES),
    message: z.string(),
    issues: z
      .array(z.strictObject({ path: z.string(), message: z.string() }))
      .optional(),
    /** The job a failed submission left behind (a workflow that could not start). */
    jobId: z.string().optional(),
  }),
});
export type ErrorResponse = z.output<typeof errorResponseSchema>;

// ---- S10: the dashboard's views (both entry points) and drop codes ----

const principalSummarySchema = z.strictObject({
  canonicalId: z.string(),
  issuer: z.string(),
  actor: z.string(),
  resolvedClaims: z.array(z.string()).optional(),
});

/** `GET /v1/me`: who the request authenticated as, what it may read, and its sign-in's age. */
export const meResponseSchema = z.strictObject({
  principal: principalSummarySchema.extend({ kind: z.string() }),
  /** Stacks with `stack:read` (`*all` resolved against the registry). */
  stacks: z.array(z.string()),
  /** Whether approve, reject, unlock and cancel would pass the recent sign-in check now. */
  recentAuth: z.strictObject({
    required: z.boolean(),
    ok: z.boolean(),
    message: z.string().optional(),
    maxAgeSec: z.number().optional(),
  }),
});
export type MeResponse = z.output<typeof meResponseSchema>;

export const stackSummarySchema = z.strictObject({
  name: z.string(),
  executor: z.string(),
  approval: z.enum(["none", "policy"]),
  slots: z.number(),
  lease: z
    .strictObject({ jobId: z.string(), expiresAt: z.number() })
    .nullable(),
  attention: z
    .strictObject({
      reason: z.string(),
      since: z.number(),
      jobId: z.string(),
      unlockJobId: z.string().optional(),
    })
    .optional(),
  queued: z.number(),
  validPlans: z.number(),
  /** The standing "N excluded changes pending" warning. */
  excludedChanges: z.number().optional(),
  lastAppliedSha: z.string().optional(),
});
export type StackSummary = z.output<typeof stackSummarySchema>;

/** `GET /v1/stacks`: the stacks the principal may read. */
export const stacksResponseSchema = z.strictObject({
  stacks: z.array(stackSummarySchema),
});

export const planSummarySchema = z.strictObject({
  id: z.string(),
  jobId: z.string(),
  status: z.string(),
  createdAt: z.number(),
  sha: z.string().optional(),
  summary: jsonValue.optional(),
});
export type PlanSummary = z.output<typeof planSummarySchema>;

/** `GET /v1/stacks/{stack}`: the stack's state, queue, valid plans and read-only configuration. */
export const stackDetailResponseSchema = z.strictObject({
  stack: stackSummarySchema,
  queue: z.array(
    z.strictObject({
      jobId: z.string(),
      kind: z.string(),
      phase: z.string(),
      enqueuedAt: z.number(),
      status: z.string().optional(),
      requester: z.string().optional(),
    }),
  ),
  plans: z.array(planSummarySchema),
  /** The registry entry as compiled (read only; nothing in it is secret). */
  config: jsonValue,
});
export type StackDetailResponse = z.output<typeof stackDetailResponseSchema>;

/** `GET /v1/plans/{planId}`: the plan record, its job and the effective policy for it. */
export const planDetailResponseSchema = z.strictObject({
  plan: z.strictObject({
    id: z.string(),
    stack: z.string(),
    jobId: z.string(),
    state: z.string(),
    current: z.boolean(),
    createdAt: z.number(),
    sha256: z.string(),
    sha: z.string().optional(),
    source: jsonValue.optional(),
    summary: jsonValue.optional(),
    obligationChanges: z.record(z.string(), z.array(z.string())).optional(),
    requiredObligations: z.array(z.string()).optional(),
  }),
  job: jobViewSchema,
  /**
   * The effective policy: the approval policy and slots in force now, the obligation scopes the
   * plan was fingerprinted with, and the preconditions and limits the run saw.
   */
  policy: z.strictObject({
    approval: jsonValue,
    obligationScopes: z.array(
      z.strictObject({ id: z.string(), scope: jsonValue }),
    ),
    credentials: jsonValue,
    preconditions: jsonValue.optional(),
    providers: jsonValue.optional(),
    provisioners: jsonValue.optional(),
  }),
});
export type PlanDetailResponse = z.output<typeof planDetailResponseSchema>;

export const changeViewSchema = z.strictObject({
  address: z.string(),
  module: z.string(),
  mode: z.enum(["managed", "data"]),
  type: z.string(),
  name: z.string(),
  provider: z.string(),
  kind: z.string(),
  actions: z.array(z.string()),
  actionReason: z.string().optional(),
  before: jsonValue,
  after: jsonValue,
  obligations: z.array(z.string()),
});
export type ChangeViewItem = z.output<typeof changeViewSchema>;

/** `GET /v1/plans/{planId}/changes?after=<n>`: a page of the masked change list. */
export const planChangesResponseSchema = z.strictObject({
  changes: z.array(changeViewSchema),
  total: z.number(),
  /** The cursor of the next page, when there is one. */
  next: z.number().optional(),
});
export type PlanChangesResponse = z.output<typeof planChangesResponseSchema>;

/** `GET /v1/stacks/{stack}/audit?after=<cursor>`. Claims are not shown, only who acted. */
export const auditResponseSchema = z.strictObject({
  events: z.array(
    z.strictObject({
      id: z.string(),
      at: z.number(),
      type: z.string(),
      principal: principalSummarySchema,
      jobId: z.string().optional(),
      planId: z.string().optional(),
      data: jsonValue.optional(),
    }),
  ),
  next: z.string().optional(),
});
export type AuditResponse = z.output<typeof auditResponseSchema>;

/** `GET /v1/jobs/{jobId}/progress?after=<n>`: cursor polling of the runner's progress. */
export const progressResponseSchema = z.strictObject({
  status: z.string(),
  progress: z.array(
    z.strictObject({ at: z.number(), step: z.string(), message: z.string() }),
  ),
  next: z.number(),
  /** The job reached a terminal status: polling may stop. */
  done: z.boolean(),
});
export type ProgressResponse = z.output<typeof progressResponseSchema>;

/** `GET /v1/jobs/{jobId}/log?phase=plan&offset=<n>`: a page of the redacted Terraform log. */
export const logResponseSchema = z.strictObject({
  phase: z.enum(["plan", "apply"]),
  /** False while the run has not written its log (it is written when the run ends). */
  available: z.boolean(),
  offset: z.number(),
  text: z.string(),
  size: z.number(),
  next: z.number().optional(),
});
export type LogResponse = z.output<typeof logResponseSchema>;

/** `GET /v1/me/queue`: what waits on the principal, per readable stack (no cross-stack index). */
export const myQueueResponseSchema = z.strictObject({
  approvals: z.array(
    z.strictObject({
      stack: z.string(),
      planId: z.string(),
      jobId: z.string(),
      obligations: z.array(z.string()),
      tier: z.string(),
      since: z.number(),
    }),
  ),
  credentials: z.array(
    z.strictObject({
      stack: z.string(),
      planId: z.string(),
      jobId: z.string(),
      slot: z.string(),
    }),
  ),
  jobs: z.array(
    z.strictObject({
      stack: z.string(),
      jobId: z.string(),
      kind: z.string(),
      status: z.string(),
      enqueuedAt: z.number(),
    }),
  ),
});
export type MyQueueResponse = z.output<typeof myQueueResponseSchema>;

/** `POST /v1/plans/{planId}/drop-codes` (dashboard, `credentials:supply`). */
export const dropCodeRequestSchema = z.strictObject({
  slot: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
});
export const dropCodeResponseSchema = z.strictObject({
  code: z.string(),
  planId: z.string(),
  slot: z.string(),
  expiresAt: z.number(),
  /** What to run where the supplier's credentials are. */
  command: z.string(),
});
export type DropCodeResponse = z.output<typeof dropCodeResponseSchema>;

/** A drop code: `sdc_` and 32 base64url characters (192 random bits). */
export const DROP_CODE = /^sdc_[A-Za-z0-9_-]{32}$/;
/** `POST /v1/drop-codes/redeem` (API, no Bearer token): the code and the supplier's credentials. */
export const redeemDropCodeRequestSchema = z.strictObject({
  code: z.string().regex(DROP_CODE),
  credentials: lentCredentialsSchema,
});
export type RedeemDropCodeRequest = z.input<typeof redeemDropCodeRequestSchema>;

/** `POST /v1/plans/{planId}/reviews/{reviewer}` (S11a, no Bearer token): a reviewer's signed verdict. */
export const verdictDeliverySchema = z.strictObject({
  /** A compact JWS (`typ` seifert-review-verdict+jwt, ES256 or EdDSA). */
  verdict: z
    .string()
    .min(1)
    .max(64 * 1024),
});
export type VerdictDelivery = z.input<typeof verdictDeliverySchema>;
