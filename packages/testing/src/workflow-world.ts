import {
  type BlobStore,
  base64ToBytes,
  bytesToBase64,
  canonicalContext,
  type EncryptionContext,
  type Executor,
  type ExecutorError,
  type ExecutorHandle,
  type ExecutorJob,
  type ExecutorRun,
  type ExecutorStatus,
  executorRunId,
  type GateResumption,
  JobWorkflow,
  type JsonValue,
  type ManagedReviewer,
  type Notifier,
  parseStackRegistry,
  type RunnerJournal,
  Scheduler,
  type Source,
  type StackEntryInput,
  type StackEntryView,
  type Vault,
  VaultError,
} from "@moriyoshi/seifert-core";
import { MemoryStore } from "./memory-store.js";
import { SequentialIds, VirtualClock } from "./store-contract.js";

/**
 * A whole job workflow over fakes, for the workflow steps, the in-process engine and the API: a
 * memory store, a scheduler, a parsed registry, a GitHub-shaped source that mints tokens, a vault
 * that binds its ciphertexts to their context, and a {@link ScriptedExecutor} whose runner the test
 * scripts.
 */
export const HEAD_SHA = "a".repeat(40);
export const TREE = `sha256:${"d".repeat(64)}`;

export function stackEntry(
  overrides: Partial<StackEntryInput> = {},
): StackEntryInput {
  return {
    source: {
      type: "github",
      repoId: 42,
      repo: "org/infra",
      path: "envs/prod",
    },
    terraform: { version: ">= 1.10" },
    executor: "ecs",
    maxTimeout: "30m",
    queueTimeout: "10m",
    target: {
      accountId: "111111111111",
      region: "ap-northeast-1",
      roleArn: "arn:aws:iam::111111111111:role/seifert-target",
    },
    planAccess: { roleArn: "arn:aws:iam::111111111111:role/seifert-plan" },
    variables: { image_tag: { type: "string", pattern: "v\\d+" } },
    approval: "none",
    ...overrides,
  };
}

export function registryOf(
  entries: Record<string, StackEntryInput>,
  /** The deployment's managed reviewers (S11a), taken as evaluated. */
  reviewers?: Record<string, { issue?: string }>,
): ReadonlyMap<string, StackEntryView> {
  const parsed = parseStackRegistry(entries, reviewers ? { reviewers } : {});
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.registry;
}

/** A GitHub-shaped source: every ref pins to {@link HEAD_SHA}; `mint` hands out a token. */
export function mintingSource(): Source & { minted: number } {
  const source = {
    kind: "github" as const,
    minted: 0,
    async resolve(
      stack: Parameters<Source["resolve"]>[0],
      request: Parameters<Source["resolve"]>[1],
    ) {
      if (stack.kind !== "github") throw new Error("github only");
      return {
        kind: "github" as const,
        type: stack.type,
        repoId: stack.repoId,
        repo: stack.repo,
        ref: request.ref ?? "refs/heads/main",
        sha: request.sha ?? HEAD_SHA,
        path: stack.path,
        scope: stack.scope,
      };
    },
    async mint() {
      source.minted += 1;
      return { token: `ghs_token${source.minted}`, expiresAt: 9e12 };
    },
    async fetch(): Promise<never> {
      throw new Error("the runner fetches");
    },
  };
  return source;
}

/** A vault whose ciphertext carries its context in the clear (a fake: nothing is secret). */
export class ContextVault implements Vault {
  readonly fingerprintKey = {
    mac: async (digest: Uint8Array) => digest.slice(0, 32),
  };
  async encrypt(
    plaintext: Uint8Array,
    context: EncryptionContext,
  ): Promise<string> {
    return bytesToBase64(
      new TextEncoder().encode(
        JSON.stringify({
          c: new TextDecoder().decode(canonicalContext(context)),
          p: bytesToBase64(plaintext),
        }),
      ),
    );
  }
  async decrypt(
    ciphertext: string,
    context: EncryptionContext,
  ): Promise<Uint8Array> {
    const parsed = JSON.parse(
      new TextDecoder().decode(base64ToBytes(ciphertext)),
    ) as { c: string; p: string };
    if (parsed.c !== new TextDecoder().decode(canonicalContext(context)))
      throw new VaultError("denied", "context mismatch");
    return base64ToBytes(parsed.p);
  }
}

/** What a scripted runner does: write to its journal, then return (it exits) or wait for cancel. */
export type RunnerScript = (
  job: ExecutorJob,
  journal: RunnerJournal,
  cancelled: AbortSignal,
) => Promise<void>;

/**
 * An `Executor` whose runs are scripts: `start` calls the script once per job (idempotent), the
 * run is `running` until the script returns, and `cancel` aborts its signal.
 */
export class ScriptedExecutor implements Executor {
  readonly runs = new Map<
    string,
    {
      handle: ExecutorHandle;
      job: ExecutorJob;
      done: boolean;
      abort: AbortController;
      cancels: number;
    }
  >();
  /** When set, `start` fails with this error. */
  failStart: ExecutorError | undefined;
  /** When true, a cancelled run never stops (a stuck backend). */
  ignoreCancel = false;
  private n = 0;

  constructor(
    private readonly journals: (jobId: string) => RunnerJournal,
    public script: RunnerScript,
  ) {}

  async start(job: ExecutorJob): Promise<ExecutorHandle> {
    const key = executorRunId(job);
    const existing = this.runs.get(key);
    if (existing) return existing.handle;
    if (this.failStart) throw this.failStart;
    const handle: ExecutorHandle = {
      executor: "scripted",
      id: `run-${++this.n}`,
      jobId: job.jobId,
      phase: job.phase,
      startedAt: 0,
    };
    const run = {
      handle,
      job,
      done: false,
      abort: new AbortController(),
      cancels: 0,
    };
    this.runs.set(key, run);
    void this.script(job, this.journals(job.jobId), run.abort.signal).finally(
      () => {
        run.done = true;
      },
    );
    return handle;
  }

  async status(handle: ExecutorHandle): Promise<ExecutorStatus> {
    const run = this.runs.get(
      executorRunId({ jobId: handle.jobId, phase: handle.phase ?? "plan" }),
    );
    if (!run || run.handle.id !== handle.id) return { state: "gone" };
    return run.done ? { state: "stopped", exitCode: 0 } : { state: "running" };
  }

  async cancel(handle: ExecutorHandle): Promise<void> {
    const run = this.runs.get(
      executorRunId({ jobId: handle.jobId, phase: handle.phase ?? "plan" }),
    );
    if (!run || run.done) return;
    run.cancels += 1;
    if (!this.ignoreCancel) run.abort.abort();
  }

  async find(run: ExecutorRun): Promise<ExecutorHandle | null> {
    return this.runs.get(executorRunId(run))?.handle ?? null;
  }
}

/** A runner script that reports at once: a plan for plan phases, success for applies. */
export const reportingRunner =
  (
    overrides: {
      status?: string;
      lock?: { mayBeHeld: boolean; id?: string };
      /** Extra fields of a plan phase's `plan` (fingerprints, obligation changes, summary). */
      plan?: Record<string, JsonValue>;
    } = {},
  ): RunnerScript =>
  async (job, journal) => {
    const status =
      overrides.status ?? (job.phase === "plan" ? "PLANNED" : "SUCCEEDED");
    await journal.report({
      at: 0,
      phase: job.phase,
      status,
      ...(overrides.lock ? { lock: overrides.lock } : {}),
      report: {
        status,
        issues: [],
        ...(status === "PLANNED"
          ? {
              plan: {
                sha256: "1".repeat(64),
                jsonSha256: "2".repeat(64),
                fingerprint: `hmac-sha256:${"3".repeat(64)}`,
                obligationFingerprints: {},
                sourceDigest: TREE,
                ...overrides.plan,
              },
            }
          : {}),
      },
    });
  };

/** A runner script that runs until cancelled, then reports `CANCELLED`. */
export const cancellableRunner: RunnerScript = async (job, journal, signal) => {
  await new Promise<void>((resolve) =>
    signal.aborted
      ? resolve()
      : signal.addEventListener("abort", () => resolve(), { once: true }),
  );
  await journal.report({
    at: 0,
    phase: job.phase,
    status: "CANCELLED",
    lock: { mayBeHeld: false },
    report: { status: "CANCELLED", issues: [] },
  });
};

export function workflowWorld(
  options: {
    stacks?: Record<string, StackEntryInput>;
    script?: RunnerScript;
    maxStopChecks?: number;
    /** The virtual clock's start (epoch ms). */
    start?: number;
    notifier?: Notifier;
    /** Managed reviewers by name (S11a). */
    reviewers?: Record<string, ManagedReviewer>;
    /** The plan JSON for review bundles. */
    blob?: Pick<BlobStore, "get">;
  } = {},
) {
  const clock = new VirtualClock(options.start);
  const store = new MemoryStore({ clock, pause: async () => {} });
  const ids = new SequentialIds("id");
  const source = mintingSource();
  const registry = registryOf(
    options.stacks ?? { net: stackEntry() },
    Object.fromEntries(
      Object.keys(options.reviewers ?? {}).map((n) => [n, {}]),
    ),
  );
  const scheduler = new Scheduler({
    store,
    clock,
    ids,
    sources: { github: source },
    credentialSlots: (name) =>
      registry.get(name)?.credentials.slots.map((slot) => slot.id) ?? [],
  });
  const vault = new ContextVault();
  const executor = new ScriptedExecutor(
    (jobId) => store.runnerJournal(jobId),
    options.script ?? reportingRunner(),
  );
  /** The engine the workflow resumes its own gate waits through, set by the test. */
  const resumer: {
    target?: { resume(gate: GateResumption): Promise<void> };
    resumed: GateResumption[];
  } = { resumed: [] };
  const workflow = new JobWorkflow({
    store,
    scheduler,
    stacks: (name) => registry.get(name),
    sources: { github: source },
    vault,
    executors: { ecs: executor },
    clock,
    orchestrator: {
      async resume(gate) {
        resumer.resumed.push(gate);
        await resumer.target?.resume(gate);
      },
    },
    ...(options.notifier ? { notifier: options.notifier } : {}),
    ...(options.reviewers
      ? {
          reviewers: options.reviewers,
          apiUrl: "https://api.seifert.test",
          deploymentName: "test",
        }
      : {}),
    ...(options.blob ? { blob: options.blob } : {}),
    ...(options.maxStopChecks === undefined
      ? {}
      : { maxStopChecks: options.maxStopChecks }),
  });
  return {
    clock,
    store,
    ids,
    source,
    scheduler,
    registry,
    vault,
    executor,
    workflow,
    resumer,
  };
}
