import type {
  ChangeScope,
  FingerprintKey,
  Preconditions,
  ProviderAllowEntry,
  ProvisionerPolicy,
  VariableDeclaration,
} from "@moriyoshi/seifert-core";
import type { CredentialProvider } from "./credentials-endpoint.js";

/**
 * What the runner needs from the rest of Seifert, as narrow local interfaces. The core ports they
 * stand for: the job record and progress writes (`Store`, `RunnerJournal`; wiring TODO(S6)),
 * the pinned source (`Source`, TODO(S5)), plan files and artifacts (`Blob`, TODO(S6)), the
 * fingerprint key and decrypted credentials (`Vault`, TODO(S6)/TODO(S8)).
 */

/**
 * The parts of a stack registry entry the runner reads. The registry's own type is
 * `StackEntryView` (`core/stack-registry.ts`); TODO(S6): derive this from it when the runner loads
 * its job from the store.
 */
export interface RunnerStack {
  name: string;
  /** The directory of the root module inside the source, `.` for the top. */
  path: string;
  /** The version constraint the Terraform binary must satisfy (`terraform.version`). */
  terraformVersion: string;
  region?: string;
  providers?: { allow?: readonly ProviderAllowEntry[] };
  provisioners: ProvisionerPolicy;
  preconditions?: Preconditions;
  credentials?: { slots: readonly { id: string }[] };
  /** The stack's declared variables; a plan job may set only these. */
  variables?: Readonly<Record<string, VariableDeclaration>>;
}

interface JobBase {
  jobId: string;
  planId: string;
  stack: RunnerStack;
  /** The request's own preconditions and provisioner mode, merged strictest-wins. */
  request?: {
    preconditions?: Preconditions;
    provisionerMode?: ProvisionerPolicy["mode"];
  };
  lockTimeoutSec: number;
  /** The job's hard deadline, epoch milliseconds (`effectiveTimeout` from the start). */
  deadline: number;
  /** The soft deadline is `deadline - graceMs` (ARCHITECTURE.md default 2 min). */
  graceMs: number;
}

export interface PlanJob extends JobBase {
  kind: "plan";
  /** `false` for `plans: parallel` (`-lock=false`). */
  lock: boolean;
  /** The obligations whose fingerprints the plan records (TODO(S7): from the approval policy). */
  obligations: readonly { id: string; scope: ChangeScope }[];
  /** Values for the stack's declared variables, checked against `stack.variables`. */
  variables?: Readonly<Record<string, unknown>>;
}

export interface ApplyJob extends JobBase {
  kind: "apply";
  /** What the plan record says, to be checked again before applying. */
  plan: {
    sha256: string;
    fingerprint: string;
    obligationFingerprints: Readonly<Record<string, string>>;
    obligations: readonly { id: string; scope: ChangeScope }[];
  };
}

export interface ArtifactPointer {
  name: string;
  sha256: string;
  size: number;
  location: string;
}

export interface ArtifactSink {
  /** Store an artifact (TODO(S6): the `Blob` port, under the job's prefix). */
  put(
    name: string,
    body: Uint8Array,
    contentType: string,
  ): Promise<ArtifactPointer>;
}

export interface ProgressEvent {
  step: string;
  message: string;
}

export interface RunnerContext {
  /** The `terraform` binary (in the image: `/opt/seifert/bin/terraform`). */
  terraform: string;
  /** The provider filesystem mirror (in the image: `/opt/seifert/providers`). */
  providerMirror: string;
  /** A writable directory for job scratch space (on a read-only root: a tmpfs or `/tmp`). */
  workRoot: string;
  inheritedEnv: Readonly<Record<string, string | undefined>>;
  now: () => number;
  signal?: AbortSignal;
  killGraceMs?: number;
  /** Fetch the job's pinned source into an empty directory and verify it (TODO(S5)). */
  fetchSource(destination: string): Promise<void>;
  /** The plan's saved `plan.bin` for an apply (TODO(S6)). */
  fetchPlanFile(planId: string): Promise<Uint8Array>;
  /** The session Terraform gets through the credentials endpoint (TODO(S6), slots TODO(S8)). */
  credentials: CredentialProvider;
  /** Secrets the runner holds besides served credentials (source tokens), never to be output. */
  knownSecrets?: readonly { name: string; value: string }[];
  /** The deployment's fingerprint key, held by the vault (TODO(S6)). */
  fingerprintKey: FingerprintKey;
  artifacts: ArtifactSink;
  /** Progress for the job record (`RunnerJournal.progress`; wiring TODO(S6)). */
  progress?: (event: ProgressEvent) => void;
  /**
   * Accept local state. Only for tests and local experiments: executors are ephemeral, so a
   * deployment must never set it.
   */
  unsafeAllowLocalBackend?: boolean;
}
