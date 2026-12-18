// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/stack-requirements.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// The mechanism (rows of kind, role, capability and purpose from which grants are derived) is kept;
// the rows are Seifert's. Errtraq's topic routes and conditional features are gone.
import type { FunctionRole, PortKind } from "./deployment-model.js";

export interface PortRequirement {
  kind: PortKind;
  role: FunctionRole;
  capability: string;
  purpose: string;
  /** The capability's narrower access must be enforced by the platform. */
  requireScoped?: boolean;
}

const row = (
  kind: PortKind,
  role: FunctionRole,
  capability: string,
  extra: Pick<PortRequirement, "requireScoped"> = {},
): PortRequirement => ({
  kind,
  role,
  capability,
  purpose: "primary",
  ...extra,
});

/**
 * Every grant a role holds, by port. A row whose port has no selection in the deployment (an
 * optional `notifier`, `reviewer` or `signer`) grants nothing. A keyed slot (`executors`,
 * `sources`) grants the row on every selection of that kind.
 *
 * - `api` and `dashboard` read and write the store (jobs, plans, approvals), start and signal job
 *   workflows (start, approval-gate resume, stop), read artifacts, encrypt into the vault (approver
 *   credentials) and publish events. Only `api` resolves source references, at submit time.
 * - `orchestrator` (the step handlers) owns status transitions in the store, reads artifacts,
 *   mints source access for the runner and stores it in the vault, publishes events and invokes the
 *   managed reviewer.
 * - `runner` writes only its own job's progress (`job-write`, scoped by session tag), reads and
 *   writes artifacts, fetches the pinned source and decrypts only its own job's secrets
 *   (`decrypt`, scoped by encryption context). It holds no orchestrator or notifier access.
 * - `reviewer` returns a verdict to its caller and holds nothing.
 */
export const PORT_REQUIREMENTS: readonly PortRequirement[] = [
  row("store", "api", "read"),
  row("store", "api", "write"),
  row("store", "dashboard", "read"),
  row("store", "dashboard", "write"),
  row("store", "orchestrator", "read"),
  row("store", "orchestrator", "write"),
  // TODO(S6): the scope is `dynamodb:LeadingKeys` = `JOB#${aws:PrincipalTag/seifert:job}`.
  row("store", "runner", "job-write", { requireScoped: true }),

  row("orchestrator", "api", "start"),
  row("orchestrator", "api", "signal"),
  row("orchestrator", "dashboard", "start"),
  row("orchestrator", "dashboard", "signal"),

  // TODO(S6): the Step Functions state machine's own role starts and stops executors through its
  // `.sync` integrations; this row stands for the step handlers' cancel path until then.
  row("executor", "orchestrator", "run"),

  row("source", "api", "resolve"),
  row("source", "orchestrator", "mint"),
  row("source", "runner", "fetch"),

  row("blob", "api", "read"),
  row("blob", "dashboard", "read"),
  row("blob", "orchestrator", "read"),
  row("blob", "runner", "read"),
  row("blob", "runner", "write"),

  row("vault", "api", "encrypt"),
  row("vault", "dashboard", "encrypt"),
  row("vault", "orchestrator", "encrypt"),
  // TODO(S6): the scope is `kms:EncryptionContext:jobId` = `${aws:PrincipalTag/seifert:job}`.
  row("vault", "runner", "decrypt", { requireScoped: true }),

  row("notifier", "api", "publish"),
  row("notifier", "dashboard", "publish"),
  row("notifier", "orchestrator", "publish"),

  row("reviewer", "orchestrator", "invoke"),
  // TODO(Later): the token issuer for machine clients holds `signer` / `sign`.
];
