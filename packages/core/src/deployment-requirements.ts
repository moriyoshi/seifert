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
 * - `api` and `dashboard` read and write the store (jobs, plans, approvals), start, signal
 *   (approval-gate resume) and stop job workflows, read artifacts, encrypt into the vault (approver
 *   credentials) and publish events. Only `api` resolves source references, at submit time.
 * - `steps` (the step handlers) owns status transitions in the store, finds, watches and stops
 *   the executor's runs (`control`), resumes its own approval-gate waits (`signal`), reads artifacts, mints source access for the runner and
 *   stores it in the vault, publishes events and invokes the managed reviewer.
 * - The workflow engine itself is not a function role. On AWS the state machine's execution role
 *   starts runners (`ecs:runTask.sync`) and invokes `steps`; the `step-functions` module builds it
 *   from the executors' `run` policies. The in-process engine runs inside the
 *   standalone process, which needs no IAM grants.
 * - `runner` writes only its own job's progress (`job-write`, scoped by session tag), reads and
 *   writes only its own plan's and job's artifacts (`job-read`, `job-write`, scoped by the
 *   `seifert:plan` and `seifert:job` session tags), fetches the pinned source, decrypts only its
 *   own job's secrets (`decrypt`, scoped by encryption context) and MACs plan digests with the
 *   fingerprint key (`mac`). It holds no orchestrator or notifier access.
 * - `reviewer` returns a verdict to its caller and holds nothing.
 */
export const PORT_REQUIREMENTS: readonly PortRequirement[] = [
  row("store", "api", "read"),
  row("store", "api", "write"),
  row("store", "dashboard", "read"),
  row("store", "dashboard", "write"),
  row("store", "steps", "read"),
  row("store", "steps", "write"),
  // `dynamodb:LeadingKeys` = `JOB#` / `RUN#${aws:PrincipalTag/seifert:job}` (`infra/modules/aws/dynamodb`).
  row("store", "runner", "job-write", { requireScoped: true }),

  row("orchestrator", "api", "start"),
  row("orchestrator", "api", "signal"),
  row("orchestrator", "api", "stop"),
  row("orchestrator", "dashboard", "start"),
  row("orchestrator", "dashboard", "signal"),
  row("orchestrator", "dashboard", "stop"),
  // GateWait resumes its own wait when a decision landed before its task token was stored (S7).
  row("orchestrator", "steps", "signal"),

  // Finalize and Watch: `Executor.find`, `status` and `cancel`. Starting a runner is the workflow
  // engine's (`run`, not a row: see above).
  row("executor", "steps", "control"),

  row("source", "api", "resolve"),
  row("source", "steps", "mint"),
  row("source", "runner", "fetch"),

  row("blob", "api", "read"),
  row("blob", "dashboard", "read"),
  row("blob", "steps", "read"),
  // `plans/${aws:PrincipalTag/seifert:plan}/` and `jobs/${aws:PrincipalTag/seifert:job}/` only.
  row("blob", "runner", "job-read", { requireScoped: true }),
  row("blob", "runner", "job-write", { requireScoped: true }),

  row("vault", "api", "encrypt"),
  row("vault", "dashboard", "encrypt"),
  row("vault", "steps", "encrypt"),
  // `kms:EncryptionContext:jobId` = `${aws:PrincipalTag/seifert:job}`, in the IAM policy and
  // again as a deny in the key policy (`infra/modules/aws/kms-vault`).
  row("vault", "runner", "decrypt", { requireScoped: true }),
  // The fingerprint key: `kms:GenerateMac` (`HMAC_SHA_256`) on the deployment's HMAC key.
  row("vault", "runner", "mac"),

  row("notifier", "api", "publish"),
  row("notifier", "dashboard", "publish"),
  row("notifier", "steps", "publish"),

  row("reviewer", "steps", "invoke"),
  // The Review step signs its requests to reviewers with `auth: signature` (S11a).
  row("signer", "steps", "sign"),
  // The audit export: write-once objects in the archive (no delete, no retention changes).
  row("audit", "steps", "export"),
  // TODO(Later): the token issuer for machine clients holds `signer` / `sign` too.
];
