import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { create as blobFs } from "@moriyoshi/seifert-blob-fs";
import { create as blobS3 } from "@moriyoshi/seifert-blob-s3";
import {
  type LentCredentials,
  RunnerJournalConflictError,
  type RunnerStartRecord,
  type Source,
} from "@moriyoshi/seifert-core";
import { create as githubSource } from "@moriyoshi/seifert-source-github-app";
import { create as s3Source } from "@moriyoshi/seifert-source-s3";
import { create as dynamoStore } from "@moriyoshi/seifert-store-dynamodb";
import { create as sqliteStore } from "@moriyoshi/seifert-store-sqlite";
import { create as kmsVault } from "@moriyoshi/seifert-vault-kms";
import { create as localVault } from "@moriyoshi/seifert-vault-local";
import {
  AssumedRoleSession,
  baseSession,
  callerIdentity,
  type Session,
  sessionNameOf,
  sourceIdentityOf,
} from "./aws-session.js";
import { backendLockId } from "./backend-lock.js";
import type { AwsCredentials } from "./credentials-endpoint.js";
import {
  BASE_CREDENTIALS_FILE_ENV,
  exposedEnvirons,
  type HandedOver,
  handOver,
  INIT_ENV,
  needsHandOver,
  takeOver,
} from "./handover.js";
import {
  type RunnerReport,
  runApplyJob,
  runPlanJob,
  runUnlockJob,
} from "./job.js";
import {
  initError,
  pollStopRequests,
  RUNTIME_API_ENV,
  runtimeLoop,
} from "./lambda.js";
import {
  type AwsRunnerSettings,
  type LocalRunnerSettings,
  parseRunnerSettings,
  type RunnerSettings,
} from "./settings.js";
import {
  type RunnerBackends,
  RunnerRefusal,
  type RunnerSessions,
  wireRun,
} from "./wiring.js";

/**
 * The runner container's entry point (ARCHITECTURE.md, "Runner" and "Runner writes", decided
 * 2026-12-24). It reads `SEIFERT_JOB_ID`, `SEIFERT_STACK` and `SEIFERT_PLAN_ID` and the image's
 * other `SEIFERT_*` settings (unknown ones are refused), assumes the job role with the session tags
 * `seifert:job`, `seifert:stack`, `seifert:plan` from its base credentials (no transitive tags,
 * re-assumed before the hour is up), reads its job through that session and refuses to run when the
 * record names another stack or plan, then runs the job with the store, blob, vault and source
 * adapters on the job session and the plan or target role session (with `SourceIdentity`) behind
 * the credentials endpoint. The report goes to the job's runner records, where Finalize reads it.
 *
 * SIGTERM (ECS stopping the task, `Executor.cancel`) and SIGINT start the graceful-stop path:
 * Terraform gets one interrupt, then the hard stop after the cancel grace. The handlers stay
 * installed for the whole run: on ECS the runner is the container's PID 1 (no init process, S9
 * follow-up), and the kernel delivers to a namespace's init only the signals it handles.
 *
 * Wherever the platform puts base credentials, or the way to them, in the runner's environment
 * (Lambda's `AWS_*` keys, ECS's `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` and metadata variables),
 * the runner first hands them over to a re-executed image of itself without them in its
 * environment and refuses to start while any readable `/proc/<pid>/environ` still holds them
 * (`handover.ts`). On ECS it then keeps the container credentials URI in memory and fetches fresh
 * base credentials from it whenever the job session is re-assumed.
 *
 * As a Lambda container image (`AWS_LAMBDA_RUNTIME_API` set, S9, `lambda.ts`) the runner then
 * serves invocations through the runtime API: the job values come in the payload, the runner
 * claims the phase (`START#<phase>`; a second invocation for it does nothing), polls for a stop
 * request (`STOP#<phase>`, the Lambda executor's cancel) and stops gracefully before Lambda's own
 * deadline.
 *
 * With `SEIFERT_BACKEND=local` (the standalone platform's executor) the runner uses the standalone
 * process's `store-sqlite`, `blob-fs` and `vault-local` instead, has no job role and no target
 * session: Terraform's credentials endpoint answers every request with an error, so only stacks
 * whose providers need no cloud credentials can run, and the caller-identity check is not made.
 * Direct mode credential slots serve what the approver lent (S8); assume mode is refused.
 */

function sourceOf(
  settings: RunnerSettings,
  type: string,
  session: Session,
): Source {
  const selection = Object.hasOwn(settings.SEIFERT_SOURCES, type)
    ? settings.SEIFERT_SOURCES[type]
    : undefined;
  if (!selection)
    throw new RunnerRefusal(
      `no source ${JSON.stringify(type)} in SEIFERT_SOURCES`,
    );
  if (selection.adapter === "source-github-app")
    return githubSource(selection.config as never);
  return s3Source(
    { region: settings.SEIFERT_REGION, ...selection.config } as never,
    { credentials: () => session.credentials() },
  );
}

function awsBackends(settings: AwsRunnerSettings): RunnerBackends {
  const region = settings.SEIFERT_REGION;
  const credentials = (session: Session) => () => session.credentials();
  const endpoint = emulatorEndpoint(settings);
  return {
    store: (session) =>
      dynamoStore(
        {
          table: settings.SEIFERT_STORE_TABLE,
          region,
          ...(endpoint ? { endpoint } : {}),
        },
        { credentials: credentials(session) },
      ),
    blob: (session) =>
      blobS3(
        {
          bucket: settings.SEIFERT_BLOB_BUCKET,
          region,
          ...(endpoint
            ? { endpoint: `${endpoint}/`, forcePathStyle: true }
            : {}),
        },
        { credentials: credentials(session) },
      ),
    vault: (session) =>
      kmsVault(
        {
          keyId: settings.SEIFERT_VAULT_KEY_ID,
          macKeyId: settings.SEIFERT_VAULT_MAC_KEY_ID,
          ...(endpoint ? { endpoint } : {}),
        },
        { credentials: credentials(session) },
      ),
    source: (type, session) => sourceOf(settings, type, session),
  };
}

/** `SEIFERT_AWS_ENDPOINT` without a trailing slash: an emulator every AWS call goes to. */
function emulatorEndpoint(settings: AwsRunnerSettings): string | undefined {
  return settings.SEIFERT_AWS_ENDPOINT?.replace(/\/+$/, "");
}

function awsSessions(
  settings: AwsRunnerSettings,
  environment: NodeJS.ProcessEnv,
): RunnerSessions {
  const endpoint = emulatorEndpoint(settings);
  const stsOf = (region: string) => ({
    region,
    ...(endpoint ? { endpoint } : {}),
  });
  const tags = {
    "seifert:job": settings.SEIFERT_JOB_ID,
    "seifert:stack": settings.SEIFERT_STACK,
    "seifert:plan": settings.SEIFERT_PLAN_ID,
  };
  const sessionName = sessionNameOf(settings.SEIFERT_JOB_ID);
  const job = new AssumedRoleSession(
    stsOf(settings.SEIFERT_REGION),
    baseSession(environment, settings.SEIFERT_REGION),
    { roleArn: settings.SEIFERT_JOB_ROLE_ARN, sessionName, tags },
  );
  return {
    job,
    target: ({ roleArn, region, sourceIdentityOf: requester }) => {
      const sts = stsOf(region);
      const session = new AssumedRoleSession(sts, job, {
        roleArn,
        sessionName,
        tags,
        sourceIdentity: sourceIdentityOf(requester),
      });
      return Object.assign(session, {
        identity: () => callerIdentity(sts, () => session.credentials()),
      });
    },
    lent: ({
      credentials,
      mode,
      roleArn,
      region,
      sourceIdentityOf: approver,
    }) => {
      const sts = stsOf(region);
      const parent = lentSession(credentials);
      if (mode === "assume" && !roleArn)
        throw new RunnerRefusal("an assume mode slot names its role");
      // Assume mode: the approver's credentials only call AssumeRole into the slot role, with
      // the approver's SourceIdentity and the job's tags (ARCHITECTURE.md).
      const session =
        mode === "assume"
          ? new AssumedRoleSession(sts, parent, {
              roleArn: roleArn as string,
              sessionName,
              tags,
              sourceIdentity: sourceIdentityOf(approver),
            })
          : parent;
      return Object.assign(session, {
        identity: () => callerIdentity(sts, () => session.credentials()),
      });
    },
  };
}

/** A session that hands out an approver's lent credentials as they are. */
function lentSession(credentials: LentCredentials): Session {
  const value: AwsCredentials = {
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
    expiration: new Date(credentials.expiration),
  };
  return { credentials: async () => value };
}

/** The standalone process's store, blob directory and vault (its key file). */
async function openLocalBackends(
  settings: LocalRunnerSettings,
): Promise<RunnerBackends> {
  const store = sqliteStore({ path: settings.SEIFERT_STORE_PATH });
  const blob = blobFs({ root: settings.SEIFERT_BLOB_ROOT });
  const key = readFileSync(settings.SEIFERT_VAULT_KEY_FILE, "utf8").trim();
  const vault = await localVault({}, { key });
  return {
    store: () => store,
    blob: () => blob,
    vault: () => vault,
    source: (type, session) => sourceOf(settings, type, session),
  };
}

/**
 * No cloud: the job session's credentials are placeholders that only a local, S3-compatible
 * source server accepts (it verifies no signature), and Terraform is lent nothing.
 */
function localSessions(): RunnerSessions {
  const job: Session = {
    credentials: async (): Promise<AwsCredentials> => ({
      accessKeyId: "seifert-local",
      secretAccessKey: "seifert-local",
      expiration: new Date(Date.now() + 3_600_000),
    }),
  };
  return {
    job,
    target: () => ({
      credentials: async () => {
        throw new Error(
          "the standalone runner lends Terraform no cloud credentials",
        );
      },
    }),
    // Direct mode slots serve what the approver lent; there is no STS for assume mode (or for a
    // caller-identity check) without a cloud.
    lent: ({ credentials, mode }) => {
      if (mode === "assume")
        throw new RunnerRefusal(
          "the standalone runner has no STS: assume mode slots need the aws platform",
        );
      return lentSession(credentials);
    },
  };
}

interface RunOptions {
  settings: RunnerSettings;
  /** Where the base credentials are read from (the process environment, or the handed-over ones). */
  credentialEnvironment: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal;
  /** Lambda: claim the phase before any work, and refuse a payload of another phase. */
  claim?: RunnerStartRecord;
  /** Lambda: poll for a stop request this often. */
  stopPollMs?: number;
}

/** One run of the job the settings name; `duplicate` when another invocation claimed the phase. */
async function runJob(
  options: RunOptions,
): Promise<{ report: RunnerReport } | { duplicate: true }> {
  const { settings } = options;
  const local = settings.SEIFERT_BACKEND === "local";
  const sessions = local
    ? localSessions()
    : awsSessions(settings, options.credentialEnvironment);
  const backends = local
    ? await openLocalBackends(settings)
    : awsBackends(settings);
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (options.signal.aborted) controller.abort();
  else options.signal.addEventListener("abort", forward, { once: true });
  const done = new AbortController();
  try {
    const wired = await wireRun({
      settings,
      backends,
      sessions,
      inheritedEnv: process.env,
      now: Date.now,
      signal: controller.signal,
    });
    const { job, context } = wired;
    if (options.claim) {
      if (wired.phase !== options.claim.phase)
        throw new RunnerRefusal(
          `job ${settings.SEIFERT_JOB_ID} is in its ${wired.phase} phase, not ${options.claim.phase} as the invocation said`,
        );
      try {
        await wired.journal.started(options.claim);
      } catch (error) {
        if (error instanceof RunnerJournalConflictError)
          return { duplicate: true };
        throw error;
      }
    }
    if (options.stopPollMs) {
      const store = backends.store(sessions.job);
      const phase = wired.phase;
      pollStopRequests({
        stopRequested: async () =>
          (await store.readRunnerRecords(settings.SEIFERT_JOB_ID)).stops?.[
            phase
          ] !== undefined,
        intervalMs: options.stopPollMs,
        controller,
        done: done.signal,
      });
    }
    if (job.kind === "unlock" && !local)
      context.backendLock = (backend) =>
        backendLockId(backend, {
          credentials: () => context.credentials.credentials(),
          region: job.stack.region ?? settings.SEIFERT_REGION,
          ...(settings.SEIFERT_BACKEND === "aws" &&
          settings.SEIFERT_AWS_ENDPOINT
            ? { endpoint: settings.SEIFERT_AWS_ENDPOINT }
            : {}),
        });
    const report =
      job.kind === "plan"
        ? await runPlanJob(job, context)
        : job.kind === "apply"
          ? await runApplyJob(job, context)
          : await runUnlockJob(job, context);
    await wired.record(report);
    return { report };
  } finally {
    done.abort();
    options.signal.removeEventListener("abort", forward);
  }
}

function refuseSettings(issues: { path: string; message: string }[]): string {
  return `refusing to start: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`;
}

/**
 * A container run (ECS, `executor-local`): the job values in the environment. `credentialEnvironment`
 * is where the base credentials come from: the handed-over variables on ECS (kept in memory only,
 * so the container credentials URI serves every refresh), the environment itself otherwise.
 */
async function containerMain(
  environment: Readonly<Record<string, string | undefined>>,
  credentialEnvironment: Readonly<Record<string, string | undefined>>,
): Promise<number> {
  const controller = new AbortController();
  // `on`, not `once`: removing the last listener restores the default action, which PID 1 ignores
  // and any other process dies of; a later signal changes nothing once the stop has begun.
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => controller.abort());
  const parsed = parseRunnerSettings(environment);
  if (!parsed.ok) {
    process.stderr.write(`seifert-runner: ${refuseSettings(parsed.issues)}\n`);
    return 2;
  }
  const result = await runJob({
    settings: parsed.settings,
    credentialEnvironment,
    signal: controller.signal,
  });
  if (!("report" in result)) return 2;
  const { report } = result;
  process.stdout.write(
    `${JSON.stringify({ status: report.status, issues: report.issues })}\n`,
  );
  return report.status === "FAILED" ? 1 : 0;
}

/** How often the Lambda runner looks for a stop request. */
const STOP_POLL_MS = 10_000;
/** The job values come per invocation; the function's environment must not set them. */
const PER_RUN_SETTINGS = [
  "SEIFERT_JOB_ID",
  "SEIFERT_STACK",
  "SEIFERT_PLAN_ID",
] as const;

/** Report a failure to start: on stderr, and to the runtime API as an init error on Lambda. */
async function refuseStart(
  lambda: boolean,
  type: string,
  message: string,
): Promise<number> {
  process.stderr.write(`seifert-runner: refusing to start: ${message}\n`);
  if (lambda)
    await initError(process.env[RUNTIME_API_ENV] as string, {
      type,
      message,
    }).catch(() => undefined);
  return 2;
}

/**
 * The re-executed image: take the handed-over variables and check that no readable
 * `/proc/<pid>/environ` holds any of them (fail closed) before anything else runs.
 */
function takeOverAndCheck():
  | {
      handed: HandedOver;
      environment: Record<string, string | undefined>;
    }
  | { type: string; message: string } {
  let taken: ReturnType<typeof takeOver>;
  try {
    taken = takeOver(process.env, {
      readFile: (path) => readFileSync(path, "utf8"),
      unlink: unlinkSync,
      rmdir: rmdirSync,
    });
  } catch (error) {
    return {
      type: "Runtime.HandOverFailed",
      message: (error as Error).message,
    };
  }
  let exposed: string[];
  try {
    exposed = exposedEnvirons(taken.secrets, {
      list: () => readdirSync("/proc"),
      environ: (pid) => {
        try {
          return readFileSync(`/proc/${pid}/environ`, "latin1");
        } catch {
          return null;
        }
      },
    });
  } catch (error) {
    return {
      type: "Runtime.CredentialsCheckFailed",
      message: (error as Error).message,
    };
  }
  if (exposed.length)
    return {
      type: "Runtime.CredentialsExposed",
      message: `the base credentials are readable in /proc/<pid>/environ of process ${exposed.join(", ")}, so Terraform could read them`,
    };
  return { handed: taken.handed, environment: taken.environment };
}

/** The Lambda runtime (after the handover and the check): serve invocations. */
async function lambdaMain(
  environment: Readonly<Record<string, string | undefined>>,
  credentialEnvironment: HandedOver,
): Promise<number> {
  const api = process.env[RUNTIME_API_ENV] as string;
  const fail = (type: string, message: string) =>
    refuseStart(true, type, message);
  for (const name of PER_RUN_SETTINGS)
    if (environment[name] !== undefined)
      return fail(
        "Runtime.ConfigInvalid",
        `${name} comes with each invocation; the function must not set it`,
      );
  await runtimeLoop({
    api,
    log: (message) => process.stderr.write(`seifert-runner: ${message}\n`),
    handle: async ({ requestId, deadlineMs, payload }) => {
      const parsed = parseRunnerSettings({
        ...environment,
        SEIFERT_JOB_ID: payload.jobId,
        SEIFERT_STACK: payload.stack,
        SEIFERT_PLAN_ID: payload.planId,
      });
      if (!parsed.ok) throw new Error(refuseSettings(parsed.issues));
      const { settings } = parsed;
      if (settings.SEIFERT_BACKEND !== "aws")
        throw new Error("the Lambda runner uses the aws backends only");
      // A warm execution environment keeps /tmp: nothing of an earlier job may be left.
      rmSync(settings.SEIFERT_WORK_ROOT, { recursive: true, force: true });
      const controller = new AbortController();
      // Stop gracefully before Lambda's own deadline: the cancel grace, the kill grace and the report.
      const lead = (settings.SEIFERT_CANCEL_GRACE_SEC + 30) * 1000;
      const timer = setTimeout(
        () => controller.abort(),
        Math.max(0, deadlineMs - Date.now() - lead),
      );
      try {
        const result = await runJob({
          settings,
          credentialEnvironment,
          signal: controller.signal,
          claim: {
            phase: payload.phase,
            at: Date.now(),
            invocation: requestId,
            deadlineAt: deadlineMs,
          },
          stopPollMs: STOP_POLL_MS,
        });
        if (!("report" in result)) return { status: "DUPLICATE" };
        return {
          status: result.report.status,
          issues: result.report.issues,
        };
      } finally {
        clearTimeout(timer);
        rmSync(settings.SEIFERT_WORK_ROOT, { recursive: true, force: true });
      }
    },
  });
  return 0;
}

/**
 * As a container's PID 1 (ECS, no init process), the handover re-executes through the image's
 * `tini` (`SEIFERT_INIT`), because Node cannot reap orphans re-parented to it. A Lambda runtime is
 * never PID 1. PID 1 without `SEIFERT_INIT` is refused rather than left without a reaper.
 */
function initFor(
  environment: Readonly<Record<string, string | undefined>>,
  lambda: boolean,
): { init?: string } {
  if (lambda || process.pid !== 1) return {};
  const init = environment[INIT_ENV];
  if (init === undefined || !init.startsWith("/"))
    throw new Error(
      `the runner is PID 1 but ${INIT_ENV} does not name an init program (an absolute path)`,
    );
  return { init };
}

async function main(): Promise<number> {
  const lambda = process.env[RUNTIME_API_ENV] !== undefined;
  // A Lambda runtime always hands over (and so reports missing credentials); a container only when
  // its platform put credential or metadata variables in its environment (ECS, not executor-local).
  if (needsHandOver(process.env, lambda))
    try {
      handOver(process.env, {
        mkdtemp: (prefix) => mkdtempSync(prefix),
        writeFile: (path, data, mode) =>
          writeFileSync(path, data, { mode, flag: "wx" }),
        execve: (file, args, env) => {
          if (!process.execve)
            throw new Error("this Node has no process.execve (22.15 or later)");
          return process.execve(file, args, env) as never;
        },
        execPath: process.execPath,
        args: [...process.execArgv, ...process.argv.slice(1)],
        tmp: "/tmp",
        ...initFor(process.env, lambda),
      });
    } catch (error) {
      return refuseStart(
        lambda,
        "Runtime.HandOverFailed",
        error instanceof Error ? error.message : String(error),
      );
    }
  if (process.env[BASE_CREDENTIALS_FILE_ENV] === undefined)
    return containerMain(process.env, process.env);
  const ready = takeOverAndCheck();
  if ("type" in ready) return refuseStart(lambda, ready.type, ready.message);
  return lambda
    ? lambdaMain(ready.environment, ready.handed)
    : containerMain(ready.environment, ready.handed);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(
      `seifert-runner: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  },
);
