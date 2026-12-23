import { runApplyJob, runPlanJob } from "./job.js";
import type { ApplyJob, PlanJob, RunnerContext } from "./ports.js";

/**
 * The runner container's entry point. SIGTERM (ECS stopping the task, `Executor.cancel`) and
 * SIGINT start the graceful-stop path: Terraform gets one interrupt, then the hard stop after the
 * cancel grace.
 *
 * TODO(S6): load the job record from the Store and write progress and the report through its
 * `RunnerJournal` (`core/store.ts`; the DynamoDB policy `job-write` confines it to the job).
 * TODO(S6): construct the job's `Source` adapter (`source-github-app` or `source-s3`, by the stack's
 * `source.type`) and give the job `Source.fetch` with the token decrypted from the vault (Prepare
 * minted it) as `RunnerContext.source`; the image's generator installs as `context.generators`.
 * TODO(S6b): the Blob, Vault and session wiring (plan and target roles). The executor passes only
 * the job ID, as `SEIFERT_JOB_ID` (`RUNNER_JOB_ID_ENV`, `core/executor.ts`); the rest comes from the
 * store. TODO(S9): the Lambda runtime API loop for the Lambda executor (the job ID in the payload).
 */

interface Wiring {
  job: PlanJob | ApplyJob;
  context: RunnerContext;
}

async function wire(_controller: AbortController): Promise<Wiring> {
  throw new Error(
    "the runner's job loading and ports are wired in S4 to S6; nothing to run yet",
  );
}

async function main(): Promise<number> {
  const controller = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => controller.abort());
  const { job, context } = await wire(controller);
  const report =
    job.kind === "plan"
      ? await runPlanJob(job, context)
      : await runApplyJob(job, context);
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
