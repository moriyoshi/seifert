import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import {
  type DeploymentConfig,
  LOCAL_DEV_ISSUER,
  parseDuration,
  parseSeifertPrivateJwk,
  signJwt,
} from "@moriyoshi/seifert-core";
import {
  LOCAL_ISSUER_MAX_LIFETIME_SEC,
  localIssuerKey,
  startStandalone,
} from "@moriyoshi/seifert-platform-standalone";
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
  standaloneState(deployment, values.deployment);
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
    if (standalone.chatUrl)
      io.out(`chat room: ${standalone.chatUrl} (sign in first)`);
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

/** The standalone deployment's state directory, refusing a deployment of another platform. */
function standaloneState(deployment: DeploymentConfig, file: string): string {
  if (deployment.platform?.manifest.id !== "standalone")
    throw new CliError(
      `platform: ${file} uses the ${deployment.platform?.manifest.id ?? "missing"} platform; seifert standalone runs the standalone platform only`,
    );
  return (deployment.platform.config as { stateDirectory: string })
    .stateDirectory;
}

/**
 * `seifert standalone token`: mint a JWS from the deployment's local issuer (`localIssuer`, its
 * key in the state directory) and print it, for `SEIFERT_TOKEN`. `sub` is `dev` unless named;
 * `--human` adds `actor_type: human` (the issuer's default actor rule); `--claim name=value`
 * adds string claims for the issuer's grants to match.
 */
export async function standaloneToken(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      deployment: { type: "string" },
      sub: { type: "string" },
      claim: { type: "string", multiple: true },
      human: { type: "boolean" },
      ttl: { type: "string" },
    },
  });
  if (!values.deployment) throw new CliError("--deployment is required");
  const deployment = await loadDeployment(values.deployment);
  const state = standaloneState(deployment, values.deployment);
  const issuer = (deployment.issuers ?? []).find(
    (i) => (i as { issuer?: unknown }).issuer === LOCAL_DEV_ISSUER,
  ) as { audience?: string; maxLifetimeSec?: number } | undefined;
  if (!issuer)
    throw new CliError(
      "issuers: the deployment trusts no local issuer: add localIssuer(...) from @moriyoshi/seifert-platform-standalone",
    );
  const ttlMs = parseDuration(values.ttl ?? "1h");
  const maxSec = issuer.maxLifetimeSec ?? LOCAL_ISSUER_MAX_LIFETIME_SEC;
  if (ttlMs === undefined || ttlMs > maxSec * 1000)
    throw new CliError(
      `--ttl must be a duration such as 30m, at most ${maxSec} s (the issuer's maxLifetimeSec)`,
    );
  const claims: Record<string, string> = {};
  for (const pair of values.claim ?? []) {
    const at = pair.indexOf("=");
    if (at <= 0) throw new CliError(`--claim ${pair}: expected name=value`);
    claims[pair.slice(0, at)] = pair.slice(at + 1);
  }
  for (const reserved of ["iss", "aud", "sub", "iat", "exp", "nbf"])
    if (reserved in claims)
      throw new CliError(
        `--claim ${reserved}: set by the command (use --sub for sub)`,
      );
  const now = Math.floor(Date.now() / 1000);
  io.out(
    await signJwt(parseSeifertPrivateJwk(localIssuerKey(state)), {
      ...claims,
      ...(values.human ? { actor_type: "human" } : {}),
      iss: LOCAL_DEV_ISSUER,
      aud: issuer.audience,
      sub: values.sub ?? "dev",
      iat: now,
      exp: now + Math.floor(ttlMs / 1000),
    }),
  );
  return 0;
}
