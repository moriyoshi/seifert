import { readFileSync } from "node:fs";
import { create as blobFs } from "@moriyoshi/seifert-blob-fs";
import { create as blobS3 } from "@moriyoshi/seifert-blob-s3";
import type { LentCredentials, Source } from "@moriyoshi/seifert-core";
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
import { runApplyJob, runPlanJob, runUnlockJob } from "./job.js";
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
 * Terraform gets one interrupt, then the hard stop after the cancel grace. TODO(S9): the Lambda
 * runtime API loop for the Lambda executor (the job values in the payload).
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
  return {
    store: (session) =>
      dynamoStore(
        { table: settings.SEIFERT_STORE_TABLE, region },
        { credentials: credentials(session) },
      ),
    blob: (session) =>
      blobS3(
        { bucket: settings.SEIFERT_BLOB_BUCKET, region },
        { credentials: credentials(session) },
      ),
    vault: (session) =>
      kmsVault(
        {
          keyId: settings.SEIFERT_VAULT_KEY_ID,
          macKeyId: settings.SEIFERT_VAULT_MAC_KEY_ID,
        },
        { credentials: credentials(session) },
      ),
    source: (type, session) => sourceOf(settings, type, session),
  };
}

function awsSessions(
  settings: AwsRunnerSettings,
  environment: NodeJS.ProcessEnv,
): RunnerSessions {
  const tags = {
    "seifert:job": settings.SEIFERT_JOB_ID,
    "seifert:stack": settings.SEIFERT_STACK,
    "seifert:plan": settings.SEIFERT_PLAN_ID,
  };
  const sessionName = sessionNameOf(settings.SEIFERT_JOB_ID);
  const job = new AssumedRoleSession(
    { region: settings.SEIFERT_REGION },
    baseSession(environment, settings.SEIFERT_REGION),
    { roleArn: settings.SEIFERT_JOB_ROLE_ARN, sessionName, tags },
  );
  return {
    job,
    target: ({ roleArn, region, sourceIdentityOf: requester }) => {
      const sts = { region };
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
      const sts = { region };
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

async function main(): Promise<number> {
  const controller = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => controller.abort());
  const parsed = parseRunnerSettings(process.env);
  if (!parsed.ok) {
    process.stderr.write(
      `seifert-runner: refusing to start: ${parsed.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}\n`,
    );
    return 2;
  }
  const { settings } = parsed;
  const local = settings.SEIFERT_BACKEND === "local";
  const sessions = local ? localSessions() : awsSessions(settings, process.env);
  const backends = local
    ? await openLocalBackends(settings)
    : awsBackends(settings);
  const wired = await wireRun({
    settings,
    backends,
    sessions,
    inheritedEnv: process.env,
    now: Date.now,
    signal: controller.signal,
  });
  const { job, context } = wired;
  if (job.kind === "unlock" && !local)
    context.backendLock = (backend) =>
      backendLockId(backend, {
        credentials: () => context.credentials.credentials(),
        region: job.stack.region ?? settings.SEIFERT_REGION,
      });
  const report =
    job.kind === "plan"
      ? await runPlanJob(job, context)
      : job.kind === "apply"
        ? await runApplyJob(job, context)
        : await runUnlockJob(job, context);
  await wired.record(report);
  process.stdout.write(
    `${JSON.stringify({ status: report.status, issues: report.issues })}\n`,
  );
  return report.status === "FAILED" ? 1 : 0;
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
