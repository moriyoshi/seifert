import { create as blobS3 } from "@moriyoshi/seifert-blob-s3";
import type { Source } from "@moriyoshi/seifert-core";
import { create as githubSource } from "@moriyoshi/seifert-source-github-app";
import { create as s3Source } from "@moriyoshi/seifert-source-s3";
import { create as dynamoStore } from "@moriyoshi/seifert-store-dynamodb";
import { create as kmsVault } from "@moriyoshi/seifert-vault-kms";
import {
  AssumedRoleSession,
  baseSession,
  callerIdentity,
  type Session,
  sessionNameOf,
  sourceIdentityOf,
} from "./aws-session.js";
import { backendLockId } from "./backend-lock.js";
import { runApplyJob, runPlanJob, runUnlockJob } from "./job.js";
import { parseRunnerSettings, type RunnerSettings } from "./settings.js";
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
 * runtime API loop for the Lambda executor (the job values in the payload). TODO(S6c): the
 * standalone platform's backends (`store-sqlite`, `blob-fs`, `vault-local`) for
 * `executor-local-docker`.
 */

function awsBackends(settings: RunnerSettings): RunnerBackends {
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
    source: (type, session): Source => {
      const selection = Object.hasOwn(settings.SEIFERT_SOURCES, type)
        ? settings.SEIFERT_SOURCES[type]
        : undefined;
      if (!selection)
        throw new RunnerRefusal(
          `no source ${JSON.stringify(type)} in SEIFERT_SOURCES`,
        );
      if (selection.adapter === "source-github-app")
        return githubSource(selection.config as never);
      return s3Source({ region, ...selection.config } as never, {
        credentials: credentials(session),
      });
    },
  };
}

function awsSessions(
  settings: RunnerSettings,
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
  const sessions = awsSessions(settings, process.env);
  const wired = await wireRun({
    settings,
    backends: awsBackends(settings),
    sessions,
    inheritedEnv: process.env,
    now: Date.now,
    signal: controller.signal,
  });
  const { job, context } = wired;
  if (job.kind === "unlock")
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
