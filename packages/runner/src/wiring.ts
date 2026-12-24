import {
  type BlobStore,
  type ChangeScope,
  changeScopeSchema,
  credentialsContext,
  type JobRecord,
  type JsonValue,
  jobBlobKey,
  type LentCredentials,
  lentCredentialsSchema,
  NO_PLAN_ID,
  planBlobKey,
  type RunnerJournal,
  type Source,
  type StackSnapshot,
  type Store,
  sourceTokenContext,
  type Vault,
} from "@moriyoshi/seifert-core";
import type { Session } from "./aws-session.js";
import type { RunnerReport } from "./job.js";
import type {
  ApplyJob,
  ArtifactPointer,
  PlanJob,
  RunnerContext,
  RunnerSlot,
  RunnerStack,
  UnlockJob,
} from "./ports.js";
import type { RunnerSettings } from "./settings.js";

/**
 * Wiring one run (ARCHITECTURE.md, "Runner writes"): the ports the runner uses, all through its
 * job session, behind the runner's local interfaces (`ports.ts`). The job record is read through
 * the job session and must name the stack and plan the executor passed; the runner's inputs
 * (`JobRecord.run`) are the stack's registry entry, the apply's plan record and the source token
 * the workflow encrypted for this job.
 */
export interface RunnerBackends {
  store(session: Session): Store;
  blob(session: Session): BlobStore;
  vault(session: Session): Vault;
  /** The `Source` of a `sources` key, for `fetch` (the GitHub token comes from the vault). */
  source(type: string, session: Session): Source;
}

export interface RunnerSessions {
  /** The job role session, tagged with the job, stack and plan. */
  job: Session;
  /** The session Terraform gets: the plan or target role, with `SourceIdentity` and the tags. */
  target(options: {
    roleArn: string;
    region: string;
    sourceIdentityOf: string;
  }): Session & {
    /**
     * The session's caller identity (STS), for the pre-init account check. Absent only for the
     * standalone platform's local backends, which have no cloud and lend Terraform nothing.
     */
    identity?(): Promise<{ account: string; arn: string }>;
  };
  /**
   * A slot's apply session from an approver's lent credentials (S8): in `assume` mode an
   * `AssumeRole` into the slot role with the approver's `SourceIdentity` and the job's session
   * tags, re-assumed before it expires; in `direct` mode the credentials as lent.
   */
  lent(options: {
    credentials: LentCredentials;
    mode: "assume" | "direct";
    roleArn?: string;
    region: string;
    sourceIdentityOf: string;
  }): IdentifiedSession;
}

/** A session and, where the backend can ask STS, its caller identity. */
export type IdentifiedSession = Session & {
  identity?(): Promise<{ account: string; arn: string }>;
};

export class RunnerRefusal extends Error {
  override name = "RunnerRefusal";
}

export interface WiredRun {
  job: PlanJob | ApplyJob | UnlockJob;
  phase: "plan" | "apply";
  context: RunnerContext;
  /** Write the report (and wait for the progress writes). */
  record(report: RunnerReport): Promise<void>;
  journal: RunnerJournal;
}

const MAX_PLAN_FILE_BYTES = 256 * 1024 * 1024;

/** Obligation scopes from the job record, parsed again (the runner trusts no shape). */
function obligationScopes(
  scopes: readonly { id: string; scope: unknown }[] | undefined,
): { id: string; scope: ChangeScope }[] {
  return (scopes ?? []).map((entry, i) => {
    const scope = changeScopeSchema.safeParse(entry.scope);
    if (!scope.success || typeof entry.id !== "string" || !entry.id)
      throw new RunnerRefusal(`the job's obligation ${i} is malformed`);
    return { id: entry.id, scope: scope.data };
  });
}

function runnerStack(stack: StackSnapshot): RunnerStack {
  return {
    name: stack.name,
    source: stack.source,
    generator: stack.generator,
    terraformVersion: stack.terraform.version,
    region: stack.target.region,
    accountId: stack.target.accountId,
    providers: stack.providers,
    provisioners: stack.provisioners,
    ...(stack.preconditions ? { preconditions: stack.preconditions } : {}),
    credentials: stack.credentials,
    variables: stack.variables,
  };
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** Check the job record against what the executor passed and what the runner can run. */
export function checkJobRecord(
  job: JobRecord | null,
  settings: Pick<
    RunnerSettings,
    "SEIFERT_JOB_ID" | "SEIFERT_STACK" | "SEIFERT_PLAN_ID"
  >,
): JobRecord & { run: NonNullable<JobRecord["run"]>; deadline: number } {
  if (!job)
    throw new RunnerRefusal(
      `job ${settings.SEIFERT_JOB_ID} is not in the store`,
    );
  if (job.id !== settings.SEIFERT_JOB_ID)
    throw new RunnerRefusal("the store answered with another job");
  if (job.stack !== settings.SEIFERT_STACK)
    throw new RunnerRefusal(
      `job ${job.id} is for stack ${job.stack}, not ${settings.SEIFERT_STACK} as the executor said`,
    );
  if ((job.planId ?? NO_PLAN_ID) !== settings.SEIFERT_PLAN_ID)
    throw new RunnerRefusal(
      `job ${job.id} is for plan ${job.planId ?? NO_PLAN_ID}, not ${settings.SEIFERT_PLAN_ID} as the executor said`,
    );
  if (job.status !== "RUNNING")
    throw new RunnerRefusal(`job ${job.id} is ${job.status}, not RUNNING`);
  if (!job.run || job.run.stack.name !== job.stack)
    throw new RunnerRefusal(
      `job ${job.id} carries no runner inputs for its stack`,
    );
  if (job.deadline === undefined)
    throw new RunnerRefusal(`job ${job.id} has no deadline`);
  if (!job.source)
    throw new RunnerRefusal(`job ${job.id} has no pinned source`);
  return job as JobRecord & {
    run: NonNullable<JobRecord["run"]>;
    deadline: number;
  };
}

export async function wireRun(options: {
  settings: RunnerSettings;
  backends: RunnerBackends;
  sessions: RunnerSessions;
  inheritedEnv: Readonly<Record<string, string | undefined>>;
  now: () => number;
  signal?: AbortSignal;
}): Promise<WiredRun> {
  const { settings, backends, sessions, now } = options;
  const store = backends.store(sessions.job);
  const record = await store.getJob(settings.SEIFERT_JOB_ID);
  let job: ReturnType<typeof checkJobRecord>;
  try {
    job = checkJobRecord(record, settings);
  } catch (error) {
    // Refused: report it, so the workflow ends the job without assuming a held lock. The job
    // session can write only the runner records of the job ID it was given.
    if (
      error instanceof RunnerRefusal &&
      record?.id === settings.SEIFERT_JOB_ID
    )
      await store
        .runnerJournal(record.id)
        .report({
          at: now(),
          phase: record.phase,
          status: "FAILED",
          lock: { mayBeHeld: false },
          report: {
            status: "FAILED",
            issues: [{ path: "job", message: error.message }],
            checks: [],
            warnings: [],
            artifacts: [],
          },
        })
        .catch(() => undefined);
    throw error;
  }
  const journal = store.runnerJournal(job.id);
  const blob = backends.blob(sessions.job);
  const vault = backends.vault(sessions.job);
  const stack = job.run.stack;
  const source = job.source as NonNullable<JobRecord["source"]>;
  const port = backends.source(source.type, sessions.job);
  if (port.kind !== source.kind)
    throw new RunnerRefusal(
      `stacks.${stack.name}.source.type: not a ${source.kind} source`,
    );
  let access: { token: string; expiresAt: number } | null = null;
  if (job.run.sourceToken)
    access = {
      token: new TextDecoder().decode(
        await vault.decrypt(
          job.run.sourceToken.ciphertext,
          sourceTokenContext(job.id),
        ),
      ),
      expiresAt: job.run.sourceToken.expiresAt,
    };
  const target = sessions.target({
    // A plan reads with the stack's read-only role; an apply or unlock writes with its target role.
    roleArn:
      job.phase === "plan" ? stack.planAccess.roleArn : stack.target.roleArn,
    region: stack.target.region,
    sourceIdentityOf: job.requester.canonicalId,
  });
  const phase = job.phase;
  const slots: RunnerSlot[] = [];
  if (job.kind !== "unlock")
    for (const slot of stack.credentials.slots) {
      let session: IdentifiedSession;
      const knownSecrets: { name: string; value: string }[] = [];
      if (phase === "plan")
        // A plan reads every slot's account with a read-only role (the stack's own by default).
        session = sessions.target({
          roleArn: slot.planRoleArn ?? stack.planAccess.roleArn,
          region: stack.target.region,
          sourceIdentityOf: job.requester.canonicalId,
        });
      else {
        const lent = job.run.credentials?.find((c) => c.slot === slot.id);
        // A slot without lent credentials is refused by the run (`prepare`), naming the slot.
        if (!lent) continue;
        if (lent.mode !== slot.mode || lent.accountId !== slot.accountId)
          throw new RunnerRefusal(
            `slot ${slot.id}'s credentials were lent for another mode or account`,
          );
        const plaintext = await vault.decrypt(
          lent.ciphertext,
          credentialsContext({
            planJobId: lent.planJobId,
            planId: job.planId as string,
            slot: slot.id,
            principal: lent.principal,
          }),
        );
        const parsed = lentCredentialsSchema.safeParse(
          JSON.parse(new TextDecoder().decode(plaintext)),
        );
        if (!parsed.success)
          throw new RunnerRefusal(
            `slot ${slot.id}'s credentials do not decrypt to lent credentials`,
          );
        knownSecrets.push(
          {
            name: "lent-secret-access-key",
            value: parsed.data.secretAccessKey,
          },
          { name: "lent-session-token", value: parsed.data.sessionToken },
        );
        session = sessions.lent({
          credentials: parsed.data,
          mode: slot.mode,
          ...(slot.roleArn ? { roleArn: slot.roleArn } : {}),
          region: stack.target.region,
          sourceIdentityOf: lent.principal,
        });
      }
      const identity = session.identity?.bind(session);
      slots.push({
        id: slot.id,
        provider: session,
        ...(identity ? { identity } : {}),
        ...(knownSecrets.length ? { knownSecrets } : {}),
      });
    }
  const writes: Promise<unknown>[] = [];
  const context: RunnerContext = {
    terraform: settings.SEIFERT_TERRAFORM,
    providerMirror: settings.SEIFERT_PROVIDER_MIRROR,
    workRoot: settings.SEIFERT_WORK_ROOT,
    inheritedEnv: options.inheritedEnv,
    now,
    ...(options.signal ? { signal: options.signal } : {}),
    cancelGraceMs: settings.SEIFERT_CANCEL_GRACE_SEC * 1000,
    source: {
      fetch: (pinned) => port.fetch(pinned, access),
      ...(access ? { token: access.token } : {}),
    },
    credentials: target,
    ...(slots.length ? { slots } : {}),
    ...(target.identity
      ? {
          callerIdentity: () =>
            (
              target.identity as () => Promise<{
                account: string;
                arn: string;
              }>
            )(),
        }
      : {}),
    fingerprintKey: vault.fingerprintKey,
    fetchPlanFile: async (planId) => {
      const object = await blob.get(planBlobKey(planId, "plan.bin"), {
        maxBytes: MAX_PLAN_FILE_BYTES,
      });
      if (!object) throw new RunnerRefusal(`plan ${planId} has no plan.bin`);
      return readAll(object.body);
    },
    artifacts: {
      async put(name, body, contentType): Promise<ArtifactPointer> {
        // The plan's files live under its plan; everything else under the job, by phase (an
        // auto job writes a log in each phase).
        const planFile =
          phase === "plan" && (name === "plan.bin" || name === "plan.json");
        const recordName = planFile ? name : `${phase}-${name}`;
        const key = planFile
          ? planBlobKey(job.planId as string, name)
          : jobBlobKey(job.id, recordName);
        const written = await blob.put(key, body, { contentType });
        const pointer = {
          name: recordName,
          sha256: written.sha256,
          size: written.size,
          location: key,
        };
        await journal.artifact(pointer);
        return pointer;
      },
    },
    progress: (event) => {
      writes.push(journal.progress(event).catch(() => undefined));
    },
  };
  const base = {
    jobId: job.id,
    planId: job.planId ?? NO_PLAN_ID,
    stack: runnerStack(stack),
    source,
    lockTimeoutSec: settings.SEIFERT_LOCK_TIMEOUT_SEC,
    deadline: job.deadline,
    graceMs: settings.SEIFERT_GRACE_SEC * 1000,
    ...(job.tags ? { tags: job.tags } : {}),
  };
  let runnerJob: PlanJob | ApplyJob | UnlockJob;
  if (job.kind === "unlock")
    runnerJob = {
      ...base,
      kind: "unlock",
      ...(job.unlock?.lockId ? { lockId: job.unlock.lockId } : {}),
    };
  else if (phase === "plan")
    runnerJob = {
      ...base,
      kind: "plan",
      lock: job.plans !== "parallel",
      // The obligations of the stack's approval policy, copied by BeforeRun (none for `approval: none`).
      obligations: obligationScopes(job.run.obligations),
      ...(job.variables ? { variables: job.variables } : {}),
    };
  else {
    const plan = job.run.plan;
    if (!plan) throw new RunnerRefusal(`job ${job.id} carries no plan record`);
    runnerJob = {
      ...base,
      kind: "apply",
      plan: {
        sha256: plan.sha256,
        fingerprint: plan.fingerprint,
        obligationFingerprints: plan.obligationFingerprints,
        // The scopes the plan was fingerprinted with (its record's), so the check is like for like.
        obligations: obligationScopes(plan.obligations),
        ...(plan.generator ? { generator: plan.generator } : {}),
      },
    };
  }
  return {
    job: runnerJob,
    phase,
    context,
    journal,
    async record(report) {
      await Promise.all(writes);
      await journal.report({
        at: now(),
        phase,
        status: report.status,
        ...(report.lock ? { lock: report.lock } : {}),
        report: JSON.parse(JSON.stringify(report)) as JsonValue,
      });
    },
  };
}
