import type {
  ChangeScope,
  FingerprintKey,
  GeneratorRecord,
  GeneratorSpec,
  PinnedSource,
  Preconditions,
  ProviderAllowEntry,
  ProvisionerPolicy,
  SourceArchive,
  StackSource,
  VariableDeclaration,
} from "@moriyoshi/seifert-core";
import type { ExtractLimits } from "./archive.js";
import type { CredentialProvider } from "./credentials-endpoint.js";
import type { GeneratorInstalls } from "./generator.js";

/**
 * What the runner needs from the rest of Seifert, as narrow local interfaces. The core ports they
 * stand for: the job record and progress writes (`Store`, `RunnerJournal`), the pinned source
 * (`Source.fetch`; the token from `Vault.decrypt` under `sourceTokenContext`), plan files and
 * artifacts (`BlobStore`, `core/blob.ts`: `plans/<planId>/` and `jobs/<jobId>/`), the fingerprint key (`Vault.fingerprintKey`, `core/vault.ts`; it is a
 * `FingerprintKey` as it is) and decrypted slot credentials (`Vault`, `credentialsContext`, S8).
 */

/**
 * The parts of a stack registry entry the runner reads. The registry's own type is
 * `StackEntryView` (`core/stack-registry.ts`); `wiring.ts` derives this from the snapshot the
 * workflow copied onto the job (`JobRecord.run.stack`).
 */
export interface RunnerStack {
  name: string;
  /**
   * The stack's registry source: `path` is the root module (or the generator's working directory),
   * `scope` the part of the source that is extracted.
   */
  source: StackSource;
  /** The pinned generator step, if any: the root to plan is what it generates. */
  generator?: GeneratorSpec | null;
  /** The version constraint the Terraform binary must satisfy (`terraform.version`). */
  terraformVersion: string;
  region?: string;
  /** The target account (`target.accountId`): the session's caller identity must be in it. */
  accountId?: string;
  providers?: { allow?: readonly ProviderAllowEntry[] };
  provisioners: ProvisionerPolicy;
  preconditions?: Preconditions;
  /** Credential slots (S8): one provider alias each, the first the default (`AWS_PROFILE`). */
  credentials?: { slots: readonly { id: string; accountId?: string }[] };
  /** The stack's declared variables; a plan job may set only these. */
  variables?: Readonly<Record<string, VariableDeclaration>>;
}

interface JobBase {
  jobId: string;
  planId: string;
  stack: RunnerStack;
  /** The job's tags, checked against `preconditions.requiredJobTags` before `init`. */
  tags?: Readonly<Record<string, string>>;
  /**
   * The job record's pinned source. An apply's carries the tree digest its plan job recorded,
   * and the runner refuses a fetched tree that differs.
   */
  source: PinnedSource;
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
    /** The generator step the plan recorded; the regenerated root must have the same digest. */
    generator?: GeneratorRecord;
  };
}

/**
 * The force-unlock job (job kind `unlock`): initialize the backend with the source of the job that
 * may have left the state lock held, then `terraform force-unlock` the recorded lock ID or, when
 * none was recorded, the one the backend holds. Its `planId` is `-` (`NO_PLAN_ID`).
 */
export interface UnlockJob extends JobBase {
  kind: "unlock";
  /** The lock ID the runner of the job that left it recorded, when it could parse one. */
  lockId?: string;
}

export interface ArtifactPointer {
  name: string;
  sha256: string;
  size: number;
  location: string;
}

export interface ArtifactSink {
  /** Store an artifact (`wiring.ts`: `BlobStore.put` under `planBlobKey` / `jobBlobKey`). */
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
  /** A cancellation's grace before the hard stop; below about 100 s (ECS `stopTimeout` is 120 s). */
  cancelGraceMs?: number;
  /**
   * The caller identity of the session Terraform gets (STS `GetCallerIdentity` through the stack's
   * region): a pre-init check that it is in the stack's account and region.
   */
  callerIdentity?: () => Promise<{ account: string; arn: string }>;
  /**
   * For an unlock job without a recorded lock ID: the ID of the lock the backend holds, or null
   * when it holds none (`backend-lock.ts`). Absent, such a job fails.
   */
  backendLock?: (backend: {
    type: string;
    config: Record<string, unknown>;
  }) => Promise<string | null>;
  /** The job's source access (`Source.fetch` with the vault-held token). */
  source: RunnerSourceAccess;
  /** Bounds for extracting the source archive (defaults in `archive.ts`). */
  extractLimits?: Partial<ExtractLimits>;
  /** The generators the image ships, by tool (none: generators are disabled, decided 2026-12-23). */
  generators?: GeneratorInstalls;
  /** The plan's saved `plan.bin` for an apply (`BlobStore.get` of `planBlobKey`). */
  fetchPlanFile(planId: string): Promise<Uint8Array>;
  /**
   * The session Terraform gets through the credentials endpoint (the plan or target role) for a
   * stack without credential slots.
   */
  credentials: CredentialProvider;
  /**
   * For a stack with credential slots: each slot's session (a plan's read-only role in the slot's
   * account; an apply's approver-lent credentials, or the slot role they assumed). Terraform then
   * gets per-slot loopback IMDS endpoints and `credentials` is not served.
   */
  slots?: readonly RunnerSlot[];
  /** Secrets the runner holds besides served credentials and the source token, never to be output. */
  knownSecrets?: readonly { name: string; value: string }[];
  /**
   * The deployment's fingerprint key, held by the vault: `Vault.fingerprintKey` (`vault-kms`
   * `GenerateMac`, `vault-local` HMAC) is passed here unchanged.
   */
  fingerprintKey: FingerprintKey;
  artifacts: ArtifactSink;
  /** Progress for the job record (`RunnerJournal.progress`). */
  progress?: (event: ProgressEvent) => void;
  /**
   * Accept local state. Only for tests and local experiments: executors are ephemeral, so a
   * deployment must never set it.
   */
  unsafeAllowLocalBackend?: boolean;
}

export interface RunnerSlot {
  id: string;
  provider: CredentialProvider;
  /** The session's caller identity, for the pre-init check against the slot's account. */
  identity?: () => Promise<{ account: string; arn: string }>;
  /** Secrets behind the session that are never served but must never be output either. */
  knownSecrets?: readonly { name: string; value: string }[];
}

export interface RunnerSourceAccess {
  /** The archive of the pinned source (`Source.fetch(pinned, access)`). */
  fetch(pinned: PinnedSource): Promise<SourceArchive>;
  /** The access token the fetch uses (a GitHub installation token): redacted as a known secret. */
  token?: string;
}
