import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  DEFAULT_PROVIDER_ALLOW_LIST,
  type DeploymentConfig,
  type DeploymentValidationIssue,
  deniedProviderEntries,
  deploymentRegistryOptions,
  deploymentReviewerOptions,
  deriveDeployment,
  type ProviderAllowEntry,
  parseStackRegistry,
  REGISTRY_ARTIFACT,
  resolveDeployment,
  type StackRegistry,
  validateDeployment,
} from "@moriyoshi/seifert-core";
import { generate, vendorModuleDirectory } from "@moriyoshi/seifert-infra-gen";
import { registryIssues as awsRegistryIssues } from "@moriyoshi/seifert-platform-aws";
import {
  RUNNER_IMAGE_GENERATORS,
  RUNNER_IMAGE_TERRAFORM_VERSION,
} from "@moriyoshi/seifert-runner/image";
import { build as esbuild } from "esbuild";
import { zip } from "./zip.js";

/**
 * The operator commands over a deployment config (ARCHITECTURE.md, "Deployment config and infra
 * generation"): `validate`, `build`, `infra generate`, and the registry compile they share.
 */

export class CliError extends Error {
  constructor(
    message: string,
    readonly issues: readonly DeploymentValidationIssue[] = [],
  ) {
    super(message);
  }
}

/** The repository root (the CLI's package lives in `packages/cli`). */
export const REPOSITORY_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

/**
 * Load a TypeScript or JavaScript module's default export: esbuild bundles it (workspace packages
 * from their sources) into a temporary file that Node imports. JSON files are read as they are.
 */
export async function loadDefault(file: string): Promise<unknown> {
  const path = resolve(file);
  if (path.endsWith(".json"))
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  const directory = await mkdtemp(join(tmpdir(), "seifert-load-"));
  try {
    const out = join(directory, `${basename(path)}.mjs`);
    await esbuild({
      entryPoints: [path],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      conditions: ["development"],
      outfile: out,
      logLevel: "error",
      banner: {
        js: "import { createRequire as __seifertRequire } from 'node:module'; const require = __seifertRequire(import.meta.url);",
      },
    });
    const module = (await import(pathToFileURL(out).href)) as {
      default?: unknown;
    };
    if (module.default === undefined)
      throw new CliError(`${file} has no default export`);
    return module.default;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function loadDeployment(file: string): Promise<DeploymentConfig> {
  return (await loadDefault(file)) as DeploymentConfig;
}

/** Platform checks of a compiled registry, by platform id. */
function platformRegistryIssues(
  deployment: DeploymentConfig,
  registry: StackRegistry,
): DeploymentValidationIssue[] {
  return deployment.platform.manifest.id === "aws"
    ? awsRegistryIssues(deployment, registry)
    : [];
}

export interface CompiledRegistry {
  registry: StackRegistry;
  /** The registry document as delivered (canonical JSON of the validated input). */
  text: string;
  sha256: string;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [
          key,
          canonical((value as Record<string, unknown>)[key]),
        ]),
    );
  return value;
}

/**
 * Compile the stack registry for a deployment: `parseStackRegistry` with the deployment's
 * executors, sources and default margin, the runner image's Terraform version and no generators
 * (the image ships none, decided 2026-12-23), its managed reviewers with their evaluation records
 * checked against the evaluation set's digest (`evalSet`; S11a: undefined fails every record),
 * then the platform's own checks.
 */
export async function compileRegistry(
  deployment: DeploymentConfig,
  raw: unknown,
  options: { evalSet?: string | undefined } = {},
): Promise<CompiledRegistry> {
  const parsed = parseStackRegistry(raw, {
    ...deploymentRegistryOptions(deployment, {
      terraformVersion: RUNNER_IMAGE_TERRAFORM_VERSION,
      generators: RUNNER_IMAGE_GENERATORS,
    }),
    reviewers: await deploymentReviewerOptions(deployment, options.evalSet),
  });
  if (!parsed.ok)
    throw new CliError("the stack registry is invalid", parsed.issues);
  const issues = platformRegistryIssues(deployment, parsed.registry);
  if (issues.length)
    throw new CliError("the stack registry is invalid", issues);
  const text = `${JSON.stringify(canonical(raw), null, 2)}\n`;
  return {
    registry: parsed.registry,
    text,
    sha256: createHash("sha256").update(text).digest("hex"),
  };
}

export function validate(deployment: DeploymentConfig): void {
  const issues = validateDeployment(deployment);
  if (issues.length) throw new CliError("the deployment is invalid", issues);
}

/** The physical functions a platform deploys as bundles (the runner is an image). */
function bundledFunctions(deployment: DeploymentConfig): string[] {
  return deriveDeployment(deployment)
    .functions.filter((fn) => !fn.roles.includes("runner"))
    .map((fn) => fn.id);
}
/** The functions that serve the dashboard role, and so carry the SPA's built files. */
function dashboardFunctions(deployment: DeploymentConfig): Set<string> {
  return new Set(
    deriveDeployment(deployment)
      .functions.filter((fn) => fn.roles.includes("dashboard"))
      .map((fn) => fn.id),
  );
}

/** Where `pnpm build` writes the dashboard SPA (`packages/ui`, Vite). */
export const UI_DIST = join(REPOSITORY_ROOT, "packages/ui/dist");

/**
 * The SPA's built files as ZIP entries under `ui/`, which the dashboard function serves from its
 * own bundle (S10). Refused when the build is missing (run `pnpm build` first).
 */
async function uiEntries(): Promise<{ name: string; data: Uint8Array }[]> {
  const entries: { name: string; data: Uint8Array }[] = [];
  const walk = async (directory: string, prefix: string) => {
    let names: { name: string; isDirectory(): boolean }[];
    try {
      names = await readdir(directory, { withFileTypes: true });
    } catch {
      throw new CliError(
        `the dashboard's SPA is not built (${UI_DIST}): run pnpm build first`,
      );
    }
    for (const entry of names.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path, `${prefix}${entry.name}/`);
      else
        entries.push({
          name: `ui/${prefix}${entry.name}`,
          data: await readFile(path),
        });
    }
  };
  await walk(UI_DIST, "");
  if (!entries.some((entry) => entry.name === "ui/index.html"))
    throw new CliError(
      `the dashboard's SPA build has no index.html (${UI_DIST})`,
    );
  return entries;
}

const HANDLERS: Record<string, string> = {
  aws: "@moriyoshi/seifert-platform-aws/handler",
};
/** The reviewer role's function (S11b): the reference reviewer's Lambda handler, its own bundle. */
const REVIEWER_HANDLER = "@moriyoshi/seifert-reference-reviewer/lambda";
/** The functions that serve the reviewer role. */
function reviewerFunctions(deployment: DeploymentConfig): Set<string> {
  return new Set(
    deriveDeployment(deployment)
      .functions.filter((fn) => fn.roles.includes("reviewer"))
      .map((fn) => fn.id),
  );
}

async function bundle(entry: string, outfile: string): Promise<void> {
  await esbuild({
    stdin: {
      contents: entry,
      resolveDir: dirname(fileURLToPath(import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    conditions: ["development"],
    legalComments: "external",
    outfile,
    logLevel: "error",
  });
}

/** The provider sets of the runner image: one per distinct allowed provider and constraint. */
export function providerSets(
  registry: StackRegistry,
): Map<string, ProviderAllowEntry> {
  const entries = new Map<string, ProviderAllowEntry>();
  const add = (entry: ProviderAllowEntry) =>
    entries.set(`${entry.source} ${entry.versions ?? ""}`, entry);
  for (const entry of DEFAULT_PROVIDER_ALLOW_LIST) add(entry);
  for (const stack of registry.values())
    for (const entry of stack.providers.allow) add(entry);
  // The registry refuses them already; the image's mirror must never hold one either.
  const denied = deniedProviderEntries([...entries.values()], "mirror");
  if (denied.length)
    throw new Error(denied.map((issue) => issue.message).join("; "));
  const sets = new Map<string, ProviderAllowEntry>();
  for (const [key, entry] of [...entries].sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    const type = entry.source.split("/").at(-1) as string;
    const digest = createHash("sha256").update(key).digest("hex").slice(0, 8);
    sets.set(`${type}-${digest}`, entry);
  }
  return sets;
}

function providerSetConfig(entry: ProviderAllowEntry): string {
  const type = entry.source.split("/").at(-1) as string;
  const source = entry.source.replace(/^registry\.terraform\.io\//, "");
  return `# Generated by seifert build: ${entry.source}${entry.versions ? ` ${entry.versions}` : ""}.
terraform {
  required_providers {
    ${type} = {
      source = ${JSON.stringify(source)}${entry.versions ? `\n      version = ${JSON.stringify(entry.versions)}` : ""}
    }
  }
}
`;
}

export interface BuildOptions {
  out: string;
  /** Lock every provider set for linux_amd64 and linux_arm64 with this terraform (network). */
  terraform?: string;
  log?: (line: string) => void;
}

/**
 * `seifert build`: the control plane's Lambda ZIPs (`functions/<id>.zip`, one esbuild bundle of the
 * platform's handler as `index.mjs`, and for a dashboard function the SPA under `ui/`), the runner bundle, and the runner image's build context
 * (`runner-image/`: the Dockerfile, the bundle and the provider sets with their lock files).
 */
export async function build(
  deployment: DeploymentConfig,
  registry: CompiledRegistry,
  options: BuildOptions,
): Promise<{ functions: Record<string, string>; imageContext: string }> {
  validate(deployment);
  const log = options.log ?? (() => {});
  const out = resolve(options.out);
  const handler = HANDLERS[deployment.platform.manifest.id];
  if (!handler)
    throw new CliError(
      `platform ${deployment.platform.manifest.id} has no function bundles to build`,
    );
  const scratch = await mkdtemp(join(tmpdir(), "seifert-build-"));
  const functions: Record<string, string> = {};
  try {
    const bundleFile = join(scratch, "index.mjs");
    await bundle(
      `export { handler } from ${JSON.stringify(handler)};`,
      bundleFile,
    );
    const code = await readFile(bundleFile);
    await mkdir(join(out, "functions"), { recursive: true });
    const dashboards = dashboardFunctions(deployment);
    const ui = dashboards.size ? await uiEntries() : [];
    const reviewers = reviewerFunctions(deployment);
    let reviewerCode: Uint8Array | undefined;
    if (reviewers.size) {
      // Its own bundle: the SDK and the model call never enter the control plane's, and the
      // test-only claude-cli backend is not imported by this entry.
      const reviewerFile = join(scratch, "reviewer.mjs");
      await bundle(
        `export { handler } from ${JSON.stringify(REVIEWER_HANDLER)};`,
        reviewerFile,
      );
      reviewerCode = await readFile(reviewerFile);
    }
    for (const id of bundledFunctions(deployment)) {
      const path = join(out, "functions", `${id}.zip`);
      await writeFile(
        path,
        zip([
          {
            name: "index.mjs",
            data: reviewers.has(id) ? (reviewerCode as Uint8Array) : code,
          },
          ...(dashboards.has(id) ? ui : []),
        ]),
      );
      functions[id] = path;
      log(`functions/${id}.zip`);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const context = join(out, "runner-image");
  await rm(context, { recursive: true, force: true });
  await mkdir(join(context, "providers"), { recursive: true });
  await bundle(
    `import "@moriyoshi/seifert-runner/main";`,
    join(context, "runner.mjs"),
  );
  await cp(
    join(REPOSITORY_ROOT, "images/runner/Dockerfile"),
    join(context, "Dockerfile"),
  );
  for (const [name, entry] of providerSets(registry.registry)) {
    const directory = join(context, "providers", name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "main.tf"), providerSetConfig(entry));
    if (options.terraform) {
      log(`locking providers/${name}`);
      await promisify(execFile)(
        options.terraform,
        ["providers", "lock", "-platform=linux_amd64", "-platform=linux_arm64"],
        { cwd: directory, env: { ...process.env, CHECKPOINT_DISABLE: "1" } },
      );
    }
  }
  log("runner-image/");
  return { functions, imageContext: context };
}

export interface GenerateOptions {
  out: string;
  /** Where the functions' ZIPs are (`seifert build`'s output); relative paths in the root. */
  functionsDirectory: string;
  /** Copy the modules next to the root (`modules/`) instead of referencing the repository's. */
  vendor?: boolean;
}

/** `seifert infra generate`: the Terraform root, with the compiled registry next to it. */
export async function generateRoot(
  deployment: DeploymentConfig,
  registry: CompiledRegistry,
  options: GenerateOptions,
): Promise<string[]> {
  validate(deployment);
  const out = resolve(options.out);
  const modules = join(REPOSITORY_ROOT, "infra/modules");
  const artifactPaths: Record<string, string> = {
    [REGISTRY_ARTIFACT]: "registry.json",
  };
  for (const id of bundledFunctions(deployment))
    artifactPaths[id] = relative(
      out,
      join(resolve(options.functionsDirectory), `${id}.zip`),
    );
  const result = generate(resolveDeployment(deployment), {
    outputDirectory: out,
    modulesDirectory: modules,
    moduleSource: options.vendor ? { mode: "vendor" } : { mode: "relative" },
    generationEnv: process.env,
    artifactPaths,
  });
  if (result.kind !== "terraform") throw new CliError(result.reason);
  await mkdir(out, { recursive: true });
  const written: string[] = [];
  for (const [name, text] of Object.entries(result.files)) {
    await writeFile(join(out, name), text);
    written.push(name);
  }
  await writeFile(join(out, "registry.json"), registry.text);
  written.push("registry.json");
  if (options.vendor) {
    await rm(join(out, vendorModuleDirectory), {
      recursive: true,
      force: true,
    });
    await cp(modules, join(out, vendorModuleDirectory), {
      recursive: true,
      filter: (source) => !/(?:^|\/)(?:\.terraform|tests)(?:\/|$)/.test(source),
    });
    written.push(`${vendorModuleDirectory}/`);
  }
  return written;
}
