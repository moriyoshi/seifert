/**
 * The shapes the dashboard reads from its BFF (`/api/v1/...`). The SPA shares no code with the
 * server packages (the layering check refuses `@moriyoshi/seifert-*` imports here), so these
 * mirror `packages/http/src/api-schema.ts` by hand, with only the fields the views use.
 */
export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

export interface PrincipalView {
  canonicalId: string;
  issuer: string;
  actor: string;
  resolvedClaims?: string[];
}
export interface Me {
  principal: PrincipalView & { kind: string };
  stacks: string[];
  recentAuth: {
    required: boolean;
    ok: boolean;
    message?: string;
    maxAgeSec?: number;
  };
}
export interface StackSummary {
  name: string;
  executor: string;
  approval: "none" | "policy";
  slots: number;
  lease: { jobId: string; expiresAt: number } | null;
  attention?: {
    reason: string;
    since: number;
    jobId: string;
    unlockJobId?: string;
  };
  queued: number;
  validPlans: number;
  excludedChanges?: number;
  lastAppliedSha?: string;
}
export interface StackDetail {
  stack: StackSummary;
  queue: {
    jobId: string;
    kind: string;
    phase: string;
    enqueuedAt: number;
    status?: string;
    requester?: string;
  }[];
  plans: {
    id: string;
    jobId: string;
    status: string;
    createdAt: number;
    sha?: string;
    summary?: Json;
  }[];
  config: Json;
}
export interface JobView {
  id: string;
  stack: string;
  kind: string;
  phase: string;
  status: string;
  version: number;
  submittedAt: number;
  updatedAt: number;
  requester: PrincipalView;
  sha?: string;
  planId?: string;
  deadline?: number;
  outcome?: { reason: string; message?: string };
  cancelRequested?: { at: number; by: string; reason?: string };
  gate?: {
    openedAt: number;
    stages: Record<string, number>;
    /** Each managed review (S11a): asked, due, and when the reviewer took the request. */
    reviews?: Record<
      string,
      { at: number; expiresAt: number; sentAt?: number }
    >;
  };
  tags?: Record<string, string>;
  credentials?: { since?: number; deadline?: number; expiresAt?: number };
}
export interface ProgressEntry {
  at: number;
  step: string;
  message: string;
}
export interface RunnerRecords {
  progress: ProgressEntry[];
  warnings: Json[];
  artifacts: { name: string; sha256: string; size: number }[];
  reports: Partial<
    Record<
      "plan" | "apply",
      {
        at: number;
        phase: string;
        status: string;
        lock?: { mayBeHeld: boolean; id?: string };
        report: Json;
      }
    >
  >;
}
export interface JobDetail {
  job: JobView;
  runner: RunnerRecords;
}
export interface Progress {
  status: string;
  progress: ProgressEntry[];
  next: number;
  done: boolean;
}
export interface LogPage {
  phase: "plan" | "apply";
  available: boolean;
  offset: number;
  text: string;
  size: number;
  next?: number;
}
export interface ObligationStatus {
  id: string;
  stage: string;
  applies: boolean;
  dropped?: string;
  changes?: string[];
  fingerprint?: string;
  met: boolean;
  approvals: {
    decisionId: string;
    canonicalId: string;
    actor: string;
    givenAt: number;
  }[];
  rejections: { decisionId: string; canonicalId: string }[];
  minWaitUntil?: number;
}
export interface Evaluation {
  state: string;
  tier: string;
  destructive: boolean;
  humanRequired: boolean;
  /** An obligation the managed reviewers' verdicts left impossible (the plan ended). */
  unmeetable?: { obligation: string; reviewers: string[] };
  expiresAt?: number;
  stages: {
    name: string;
    applies: boolean;
    openedAt?: number;
    met: boolean;
    acceptEarly: boolean;
    timeoutAt?: number;
    obligations: ObligationStatus[];
  }[];
}
export interface CredentialSlotView {
  slot: string;
  mode: string;
  accountId: string;
  minRemainingMs: number;
  supplied: boolean;
  principal?: PrincipalView;
  callerArn?: string;
  suppliedAt?: number;
  expiresAt?: number;
}
/** A managed AI reviewer's verdict (S11a). */
export interface ReviewView {
  reviewer: string;
  risk: string;
  rationale: string;
  findings: { severity: string; address?: string; message: string }[];
  abstain?: { reason: string; detail?: string };
}
export interface DecisionView {
  id: string;
  at: number;
  /** `abstain` only from a managed reviewer: recorded, never counted. */
  decision: "approve" | "reject" | "withdraw" | "abstain";
  obligations: string[];
  principal: PrincipalView;
  comment?: string;
  carriedFrom?: { planId: string; decisionId: string; givenAt: number };
  review?: ReviewView;
}
export interface Approval {
  plan: {
    id: string;
    stack: string;
    jobId: string;
    state: string;
    current: boolean;
    sha256: string;
    sha?: string;
    fingerprint: string;
    obligationFingerprints: Record<string, string>;
    requiredObligations?: string[];
  };
  job: JobView;
  evaluation?: Evaluation;
  decisions: DecisionView[];
  /** The obligations the viewer may decide on (absent for `approval: none`). */
  eligibleObligations?: string[];
  credentials: CredentialSlotView[];
}
export interface PlanDetail {
  plan: {
    id: string;
    stack: string;
    jobId: string;
    state: string;
    current: boolean;
    createdAt: number;
    sha256: string;
    sha?: string;
    summary?: Json;
    obligationChanges?: Record<string, string[]>;
    requiredObligations?: string[];
  };
  job: JobView;
  policy: {
    approval: Json;
    obligationScopes: { id: string; scope: Json }[];
    credentials: Json;
    preconditions?: Json;
    providers?: Json;
    provisioners?: Json;
  };
}
export interface ChangeView {
  address: string;
  module: string;
  mode: string;
  type: string;
  name: string;
  provider: string;
  kind: string;
  actions: string[];
  actionReason?: string;
  before: Json;
  after: Json;
  obligations: string[];
}
export interface ChangesPage {
  changes: ChangeView[];
  total: number;
  next?: number;
}
export interface AuditPage {
  events: {
    id: string;
    at: number;
    type: string;
    principal: PrincipalView;
    jobId?: string;
    planId?: string;
    data?: Json;
  }[];
  next?: string;
}
export interface MyQueue {
  approvals: {
    stack: string;
    planId: string;
    jobId: string;
    obligations: string[];
    tier: string;
    since: number;
  }[];
  credentials: { stack: string; planId: string; jobId: string; slot: string }[];
  jobs: {
    stack: string;
    jobId: string;
    kind: string;
    status: string;
    enqueuedAt: number;
  }[];
}
export interface DropCode {
  code: string;
  planId: string;
  slot: string;
  expiresAt: number;
  command: string;
}
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    issues?: { path: string; message: string }[];
  };
}
