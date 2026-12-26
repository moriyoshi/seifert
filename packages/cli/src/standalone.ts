import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import type { DeploymentConfig } from "@moriyoshi/seifert-core";
import { startStandalone } from "@moriyoshi/seifert-platform-standalone";
import type { Io } from "./main.js";
import { CliError, loadDefault, loadDeployment, validate } from "./operator.js";
import { EVAL_SET_DIRECTORY, evalSetDigestOf } from "./reviewer-eval.js";

/**
 * The Terraform version of the deployment's process-mode executors (`<terraform> version
 * -json`); they must agree. A docker-only deployment names it with `--terraform-version`.
 */
async function detectTerraformVersion(
  deployment: DeploymentConfig,
): Promise<string> {
  const binaries = new Set<string>();
  for (const selection of Object.values(deployment.executors ?? {})) {
    const config = selection.config as { mode?: string; terraform?: string };
    if (config.mode === "process" && config.terraform)
      binaries.add(config.terraform);
  }
  if (!binaries.size)
    throw new CliError(
      "no process-mode executor names a terraform binary: give --terraform-version",
    );
  const versions = new Set<string>();
  for (const binary of binaries) {
    const { stdout } = await promisify(execFile)(binary, ["version", "-json"]);
    const version = (JSON.parse(stdout) as { terraform_version?: unknown })
      .terraform_version;
    if (typeof version !== "string")
      throw new CliError(`${binary} version -json names no terraform_version`);
    versions.add(version);
  }
  if (versions.size > 1)
    throw new CliError(
      `the executors' terraform binaries disagree (${[...versions].join(", ")}): give --terraform-version`,
    );
  return [...versions][0] as string;
}

/**
 * `seifert standalone serve`: start the standalone platform (the API, the in-process workflow,
 * the runner as the local executor's child, the archive and state services and, with the
 * `dashboard` role, the dashboard) from a deployment and a stack registry, print where each
 * listens, and run until SIGINT or SIGTERM (or `io.stop`).
 */
export async function standaloneServe(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      deployment: { type: "string" },
      registry: { type: "string" },
      "eval-set": { type: "string" },
      "terraform-version": { type: "string" },
    },
  });
  if (!values.deployment) throw new CliError("--deployment is required");
  if (!values.registry) throw new CliError("--registry is required");
  const deployment = await loadDeployment(values.deployment);
  if (deployment.platform?.manifest.id !== "standalone")
    throw new CliError(
      `platform: ${values.deployment} uses the ${deployment.platform?.manifest.id ?? "missing"} platform; seifert standalone serve runs the standalone platform only`,
    );
  validate(deployment);
  const registry = await loadDefault(values.registry);
  const terraformVersion =
    values["terraform-version"] ?? (await detectTerraformVersion(deployment));
  const standalone = await startStandalone({
    deployment,
    registry,
    terraformVersion,
    environment: io.environment,
    // Managed reviewers count only with a record of this set (S11a).
    ...(Object.keys(deployment.reviewers ?? {}).length
      ? {
          reviewerEvaluationSet: await evalSetDigestOf(
            values["eval-set"] ?? EVAL_SET_DIRECTORY,
          ),
        }
      : {}),
    output: (jobId, line) => io.out(`[${jobId}] ${line}`),
  });
  io.out(
    `deployment ${deployment.name}: ${standalone.registry.size} stacks, terraform ${terraformVersion}`,
  );
  io.out(`api: ${standalone.url}`);
  io.out(`services (archives and state): ${standalone.servicesUrl}`);
  io.out(`stack archives: ${standalone.archives}/<bucket>/<key>`);
  if (standalone.dashboardUrl) {
    io.out(`dashboard: ${standalone.dashboardUrl}`);
    const users = Object.keys(
      (
        deployment.platform.config as {
          dashboard?: { devUsers?: Record<string, unknown> };
        }
      ).dashboard?.devUsers ?? {},
    );
    for (const user of users)
      io.out(
        `  sign in as ${user}: ${standalone.dashboardUrl}/_dev/login?user=${user}`,
      );
  } else io.out("no dashboard: the deployment's roles do not include it");
  await (io.stop ??
    new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    }));
  await standalone.close();
  io.out("stopped");
  return 0;
}
