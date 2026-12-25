import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type DeploymentConfig,
  type EvalCase,
  type EvaluationRun,
  evaluationSetDigest,
  parseEvalSet,
  reviewerConfigDigest,
  runReviewerEvaluation,
} from "@moriyoshi/seifert-core";
import { evaluationReviewer as awsReviewer } from "@moriyoshi/seifert-platform-aws";
import { evaluationReviewer as standaloneReviewer } from "@moriyoshi/seifert-platform-standalone";
import { CliError, REPOSITORY_ROOT } from "./operator.js";

/**
 * `seifert reviewer eval` (ARCHITECTURE.md, "Managed reviewers (S11a)"): run a deployment's
 * managed reviewer over the repository's evaluation set and write the record the deployment
 * commits as the reviewer's `evaluation`. Against a real reviewer this needs its network and
 * credentials; the tests run it against scripted endpoints only.
 */

/** The evaluation set kept in the repository. */
export const EVAL_SET_DIRECTORY = join(REPOSITORY_ROOT, "evals/reviewer/cases");

/** Read and check every `*.json` case of a directory, in name order. */
export async function loadEvalSet(
  directory: string = EVAL_SET_DIRECTORY,
): Promise<{ cases: EvalCase[]; digest: string }> {
  let names: string[];
  try {
    names = (await readdir(directory))
      .filter((n) => n.endsWith(".json"))
      .sort();
  } catch {
    throw new CliError(`the evaluation set ${directory} cannot be read`);
  }
  const inputs: unknown[] = [];
  for (const name of names)
    try {
      inputs.push(JSON.parse(await readFile(join(directory, name), "utf8")));
    } catch {
      throw new CliError(`the evaluation case ${name} is not JSON`);
    }
  const parsed = parseEvalSet(inputs);
  if (!parsed.ok)
    throw new CliError(
      "the evaluation set is invalid",
      parsed.issues.map((issue) => {
        const at = issue.indexOf(": ");
        const [, i, rest] = /^cases\.(\d+)(.*)$/.exec(issue.slice(0, at)) ?? [];
        return {
          path:
            i === undefined ? issue.slice(0, at) : `${names[Number(i)]}${rest}`,
          message: issue.slice(at + 2),
        };
      }),
    );
  return {
    cases: parsed.cases,
    digest: await evaluationSetDigest(parsed.cases),
  };
}

/** The set's digest, or undefined when it cannot be read (every record then fails: closed). */
export async function evalSetDigestOf(
  directory: string = EVAL_SET_DIRECTORY,
): Promise<string | undefined> {
  try {
    return (await loadEvalSet(directory)).digest;
  } catch {
    return undefined;
  }
}

export async function evaluateReviewer(
  deployment: DeploymentConfig,
  name: string,
  options: {
    cases: readonly EvalCase[];
    environment: Readonly<Record<string, string | undefined>>;
    fetch?: typeof fetch;
    now: number;
  },
): Promise<EvaluationRun> {
  const selection = deployment.reviewers?.[name];
  if (!selection)
    throw new CliError(`no reviewer ${name} in the deployment's reviewers`);
  const build =
    deployment.platform.manifest.id === "aws"
      ? awsReviewer
      : deployment.platform.manifest.id === "standalone"
        ? standaloneReviewer
        : undefined;
  if (!build)
    throw new CliError(
      `the ${deployment.platform.manifest.id} platform has no managed reviewers`,
    );
  let managed: ReturnType<typeof awsReviewer>;
  try {
    managed = build(deployment, name, {
      environment: options.environment,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  } catch (error) {
    throw new CliError((error as Error).message);
  }
  return runReviewerEvaluation({
    reviewer: managed.reviewer,
    reviewerName: name,
    cases: options.cases,
    reviewerConfig: await reviewerConfigDigest(
      selection.manifest.id,
      selection.config,
    ),
    timeoutMs: managed.timeoutMs,
    now: options.now,
  });
}
