import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StsError, stsVerifier } from "@moriyoshi/seifert-aws-signing";
import { create as fsBlob } from "@moriyoshi/seifert-blob-fs";
import {
  base64ToBytes,
  type Clock,
  CredentialVerificationError,
  type CredentialVerifier,
  type DeploymentConfig,
  deploymentRegistryOptions,
  deploymentReviewerOptions,
  type Executor,
  isEnvRef,
  JobWorkflow,
  type Logger,
  type ManagedReviewer,
  type Orchestrator,
  type PublicKeyTokenSigner,
  parseAuthSettings,
  parseStackRegistry,
  type RequestAuth,
  type Reviewer,
  randomIds,
  resolveDeployment,
  Scheduler,
  type Source,
  type StackRegistry,
  systemClock,
  type TokenSigner,
  type VerdictKeys,
} from "@moriyoshi/seifert-core";
import { create as localExecutor } from "@moriyoshi/seifert-executor-local";
import {
  assetContentType,
  createApiApp,
  createAuthenticator,
  createDashboardApp,
  type DashboardAssets,
} from "@moriyoshi/seifert-http";
import { create as inProcessOrchestrator } from "@moriyoshi/seifert-orchestrator-inprocess";
import { create as httpReviewer } from "@moriyoshi/seifert-reviewer-http";
import { create as secretSigner } from "@moriyoshi/seifert-signer-secret";
import { create as s3Source } from "@moriyoshi/seifert-source-s3";
import { create as sqliteStore } from "@moriyoshi/seifert-store-sqlite";
import { create as localVault } from "@moriyoshi/seifert-vault-local";
import { configSchema, LOCAL_EVENTS_ID } from "./deployment.js";
import { createDevChat } from "./dev-chat.js";
import { createDevProxy } from "./dev-proxy.js";
import { localEventsFile } from "./local-events.js";
import { type Served, serve } from "./serve.js";
import { servicesApp } from "./services.js";

/** Lent credentials validated against the configured STS endpoint (S8). */
function stsCredentialVerifier(options: {
  endpoint: string;
}): CredentialVerifier {
  const sts = stsVerifier(options);
  const mapped = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      if (error instanceof StsError)
        throw new CredentialVerificationError(error.code, error.message);
      throw error;
    }
  };
  return {
    callerIdentity: (credentials, region) =>
      mapped(() => sts.callerIdentity(credentials, region)),
    assumeRole: (credentials, request) =>
      mapped(() => sts.assumeRole(credentials, request)),
  };
}

/**
 * The standalone process: the API on a loopback port, the workflow in process, the runner as the
 * local executor's child, and the archive and state services. Only the `env()` reference form is
 * resolved in adapter configs (from `environment`), as the platform's manifest declares.
 */
export interface StandaloneOptions {
  deployment: DeploymentConfig;
  /** The stack registry document (compiled against the deployment here). */
  registry: unknown;
  /** The Terraform version the runner will use (the registry's constraints must allow it). */
  terraformVersion: string;
  environment?: Readonly<Record<string, string | undefined>>;
  clock?: Clock;
  logger?: Logger;
  /** Replaces the deployment's executors (tests: a scripted runner, no processes). */
  executors?: Readonly<Record<string, Executor>>;
  /** The runner's output lines. */
  output?: (jobId: string, line: string) => void;
  /** The dashboard SPA's built files (default: `packages/ui/dist` of this repository). */
  dashboardAssets?: string;
  /**
   * The reviewer evaluation set's digest (S11a, `evaluationSetDigest` of the repository's set),
   * against which each managed reviewer's evaluation record is checked. Without it no record
   * holds, so a registry naming a managed reviewer is refused.
   */
  reviewerEvaluationSet?: string;
}

/** The repository's dashboard build, which `pnpm build` writes. */
const UI_DIST = fileURLToPath(new URL("../../../ui/dist/", import.meta.url));
function directoryAssets(root: string): DashboardAssets {
  return {
    async get(path) {
      if (
        path !== "index.html" &&
        !/^assets\/[A-Za-z0-9._-]{1,128}$/.test(path)
      )
        return null;
      try {
        return {
          body: new Uint8Array(await readFile(join(root, path))),
          contentType: assetContentType(path),
        };
      } catch {
        return null;
      }
    },
  };
}

export interface Standalone {
  /** The API's origin. */
  url: string;
  /** The dashboard's origin, when the deployment serves the dashboard role (S10). */
  dashboardUrl?: string;
  /** The development chat room, with `dashboard.chat`. */
  chatUrl?: string;
  /** The archive and state services' origin (`/_state/<stack>`, `/<bucket>/<key>`). */
  servicesUrl: string;
  /** Where stack archives go: `<archives>/<bucket>/<key>`. */
  archives: string;
  registry: StackRegistry;
  workflow: JobWorkflow;
  close(): Promise<void>;
}

/** The S3 region the source adapter signs for (the archive server ignores it). */
const LOCAL_REGION = "us-east-1";

function resolveEnv(
  value: unknown,
  environment: Readonly<Record<string, string | undefined>>,
  at: string,
): unknown {
  if (isEnvRef(value)) {
    const raw = environment[value.name] ?? value.defaultValue;
    if (raw === undefined)
      throw new Error(`${at}: the environment has no ${value.name}`);
    return raw + (value.suffix ?? "");
  }
  if (Array.isArray(value))
    return value.map((item, i) => resolveEnv(item, environment, `${at}.${i}`));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        resolveEnv(item, environment, `${at}.${key}`),
      ]),
    );
  return value;
}

/** The deployment's signer (`signer-secret` with the private JWK from the runtime environment). */
export function standaloneSigner(
  deployment: DeploymentConfig,
  environment: Readonly<Record<string, string | undefined>>,
): (() => Promise<PublicKeyTokenSigner>) | undefined {
  const selection = deployment.signer;
  if (!selection) return undefined;
  const binding = selection.infra.bindings.find((b) => b.purpose === "primary");
  const jwk =
    binding && isEnvRef(binding.value)
      ? environment[binding.value.name]
      : undefined;
  let signer: Promise<PublicKeyTokenSigner> | undefined;
  return () => {
    if (jwk === undefined)
      return Promise.reject(
        new Error("signer: the runtime environment has no signing key"),
      );
    signer ??= secretSigner({}, { jwk });
    return signer;
  };
}

/**
 * A managed reviewer of a standalone deployment (S11a): `reviewer-http` with `auth: hmac` (its key
 * from the runtime environment, `key: env(...)`) or `auth: signature` (the deployment's signer).
 * The runtime and `seifert reviewer eval` build it alike.
 */
export function evaluationReviewer(
  deployment: DeploymentConfig,
  name: string,
  dependencies: {
    environment: Readonly<Record<string, string | undefined>>;
    fetch?: typeof fetch;
    /** Overrides the deployment's signer (the CLI's `--signer-jwk`). */
    signer?: () => Promise<TokenSigner>;
  },
): ManagedReviewer {
  const selection = deployment.reviewers?.[name];
  if (!selection)
    throw new Error(`no reviewer ${name} in the deployment's reviewers`);
  if (selection.manifest.id !== "reviewer-http")
    throw new Error(
      `reviewers.${name}: the standalone platform composes reviewer-http, not ${selection.manifest.id}`,
    );
  const config = resolveEnv(
    selection.config,
    dependencies.environment,
    `reviewers.${name}.config`,
  ) as {
    url: string;
    auth: "signature" | "hmac";
    key?: string;
    timeoutSec?: number;
    maxBundleBytes?: number;
  };
  const signer =
    dependencies.signer ??
    standaloneSigner(deployment, dependencies.environment);
  let built: Promise<Reviewer> | undefined;
  const build = async (): Promise<Reviewer> => {
    let auth: RequestAuth;
    if (config.auth === "hmac")
      auth = { kind: "hmac", key: base64ToBytes(String(config.key).trim()) };
    else {
      if (!signer)
        throw new Error("auth: signature needs the deployment's signer");
      auth = { kind: "signature", signer: await signer() };
    }
    return httpReviewer(
      { url: config.url },
      { auth, ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}) },
    );
  };
  return {
    reviewer: {
      async request(delivery) {
        built ??= build();
        try {
          return await (await built).request(delivery);
        } catch (error) {
          built = undefined;
          return {
            accepted: false,
            reason: "transport",
            detail: error instanceof Error ? error.message : "error",
          };
        }
      },
    },
    timeoutMs: (config.timeoutSec ?? 3600) * 1000,
    ...(config.maxBundleBytes ? { maxBundleBytes: config.maxBundleBytes } : {}),
  };
}

export async function startStandalone(
  options: StandaloneOptions,
): Promise<Standalone> {
  const deployment = resolveDeployment(options.deployment);
  const environment = options.environment ?? process.env;
  const clock = options.clock ?? systemClock;
  const config = configSchema.parse(deployment.platform.config);
  const state = config.stateDirectory;
  const paths = {
    archives: join(state, "archives"),
    states: join(state, "tfstate"),
    events: join(state, "events.jsonl"),
    work: join(state, "work"),
    vaultKey: join(state, "vault.key"),
  };
  for (const directory of [state, paths.archives, paths.states, paths.work])
    await mkdir(directory, { recursive: true, mode: 0o700 });

  const parsed = parseStackRegistry(options.registry, {
    ...deploymentRegistryOptions(deployment, {
      terraformVersion: options.terraformVersion,
    }),
    reviewers: await deploymentReviewerOptions(
      deployment,
      options.reviewerEvaluationSet,
    ),
  });
  if (!parsed.ok)
    throw new Error(
      `the stack registry is invalid: ${parsed.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
    );
  const registry = parsed.registry;
  const stacks = (name: string) => registry.get(name);

  const storeConfig = resolveEnv(
    deployment.store.config,
    environment,
    "store.config",
  ) as {
    path: string;
  };
  const blobConfig = resolveEnv(
    deployment.blob.config,
    environment,
    "blob.config",
  ) as {
    root: string;
  };
  await mkdir(blobConfig.root, { recursive: true, mode: 0o700 });
  // vault-local's key arrives by value (its binding, `SEIFERT_VAULT_KEY` from the environment
  // reference); the runner reads the same key from a file only this user can read.
  const keyBinding = deployment.vault.infra.bindings.find(
    (binding) => binding.purpose === "primary",
  );
  const key =
    keyBinding && isEnvRef(keyBinding.value)
      ? environment[keyBinding.value.name]
      : undefined;
  if (!key)
    throw new Error(
      "vault: the standalone platform needs the vault key as a runtime environment value (localVault({ secret: env(...) }))",
    );
  await writeFile(paths.vaultKey, key, { mode: 0o600 });
  await chmod(paths.vaultKey, 0o600);

  const services = await serve(
    servicesApp({ archives: paths.archives, states: paths.states }).fetch,
    config.servicesPort,
  );
  const closers: Served[] = [services];
  try {
    const store = sqliteStore({ path: storeConfig.path }, { clock });
    const vault = await localVault({}, { key });
    const placeholder = async () => ({
      accessKeyId: "seifert-local",
      secretAccessKey: "seifert-local",
    });
    const sourceConfigs: Record<string, Record<string, unknown>> = {};
    const sources: Record<string, Source> = {};
    for (const [key_, selection] of Object.entries(deployment.sources)) {
      const own = selection.config as Record<string, unknown>;
      sourceConfigs[key_] = {
        ...own,
        endpoint: services.url,
        forcePathStyle: true,
      };
      sources[key_] = s3Source(
        { region: LOCAL_REGION, ...sourceConfigs[key_] } as never,
        { credentials: placeholder },
      );
    }
    const scheduler = new Scheduler({
      store,
      clock,
      ids: randomIds,
      sources,
      credentialSlots: (name) =>
        registry.get(name)?.credentials.slots.map((slot) => slot.id) ?? [],
    });
    const runnerSettings: Record<string, string> = {
      SEIFERT_BACKEND: "local",
      SEIFERT_REGION: LOCAL_REGION,
      SEIFERT_STORE_PATH: storeConfig.path,
      SEIFERT_BLOB_ROOT: blobConfig.root,
      SEIFERT_VAULT_KEY_FILE: paths.vaultKey,
      SEIFERT_WORK_ROOT: paths.work,
      SEIFERT_SOURCES: JSON.stringify(
        Object.fromEntries(
          Object.entries(sourceConfigs).map(([k, c]) => [
            k,
            { adapter: "source-s3", config: c },
          ]),
        ),
      ),
    };
    const executors: Record<string, Executor> = options.executors
      ? { ...options.executors }
      : Object.fromEntries(
          Object.entries(deployment.executors).map(([k, selection]) => [
            k,
            localExecutor(
              {
                ...(selection.config as Record<string, unknown>),
                settings: runnerSettings,
                mounts: [state],
              } as never,
              {
                clock,
                ...(options.logger ? { logger: options.logger } : {}),
                ...(options.output ? { output: options.output } : {}),
              },
            ),
          ]),
        );
    // Managed reviewers (S11a): endpoints signed with a key from the runtime environment.
    const reviewers: Record<string, ManagedReviewer> = {};
    for (const name of Object.keys(deployment.reviewers ?? {}))
      reviewers[name] = evaluationReviewer(deployment, name, { environment });
    const apiUrl: { current?: string } = {};
    const reviewerKeys: Record<string, VerdictKeys> = Object.fromEntries(
      Object.entries(deployment.reviewers ?? {}).map(([name, selection]) => [
        name,
        (selection.config as { verdictKeys: VerdictKeys }).verdictKeys,
      ]),
    );
    const signer = standaloneSigner(deployment, environment);
    const signerJwks = signer
      ? { keys: [(await signer()).publicJwk] }
      : undefined;
    // The engine drives the workflow, and GateWait resumes its own wait through the engine.
    const engine: { current?: Orchestrator } = {};
    const workflow = new JobWorkflow({
      store,
      scheduler,
      stacks,
      sources,
      vault,
      executors,
      clock,
      orchestrator: {
        async resume(gate) {
          await engine.current?.resume(gate);
        },
      },
      ...(deployment.notifier?.manifest.id === LOCAL_EVENTS_ID
        ? { notifier: localEventsFile(paths.events) }
        : {}),
      ...(Object.keys(reviewers).length ? { reviewers } : {}),
      blob: fsBlob({ root: blobConfig.root }),
      // Reviewers deliver verdicts to this process's API (known once it listens).
      apiUrl: () => apiUrl.current,
      deploymentName: deployment.name,
      ...(options.logger ? { logger: options.logger } : {}),
    });
    const orchestratorConfig = resolveEnv(
      deployment.orchestrator.config,
      environment,
      "orchestrator.config",
    ) as Record<string, unknown>;
    const orchestrator = inProcessOrchestrator(orchestratorConfig as never, {
      steps: workflow,
      clock,
      ...(options.logger ? { logger: options.logger } : {}),
    });
    engine.current = orchestrator;
    const authenticate = createAuthenticator({
      entry: "api",
      settings: parseAuthSettings(
        { issuers: deployment.issuers },
        { deploymentName: deployment.name },
      ),
      now: () => Math.floor(clock.now() / 1000),
    });
    const app = createApiApp({
      authenticate,
      scheduler,
      store,
      stacks,
      stackNames: () => [...registry.keys()],
      blob: fsBlob({ root: blobConfig.root }),
      orchestrator,
      clock,
      vault,
      ...(config.sts
        ? { verifier: stsCredentialVerifier({ endpoint: config.sts.endpoint }) }
        : {}),
      ...(Object.keys(reviewerKeys).length ? { reviewerKeys } : {}),
      ...(signerJwks ? { signerJwks } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    });
    const api = await serve(app.fetch, config.port);
    closers.push(api);
    apiUrl.current = api.url;
    let dashboardUrl: string | undefined;
    if (config.dashboard && deployment.proxyAuth !== undefined) {
      const now = () => Math.floor(clock.now() / 1000);
      const settings = parseAuthSettings(
        { proxyAuth: deployment.proxyAuth },
        { deploymentName: deployment.name },
      );
      const proxySettings = settings.proxyAuth;
      if (!proxySettings)
        throw new Error("proxyAuth: required by the dashboard");
      const devUsers = config.dashboard.devUsers;
      const devProxy =
        proxySettings.preset === "dev" && devUsers
          ? await createDevProxy({
              users: devUsers as Record<string, Record<string, never>>,
              now,
              // The development chat room (dashboard.chat), on the dashboard's origin.
              ...(config.dashboard.chat
                ? {
                    pages: createDevChat({
                      eventsPath: paths.events,
                      chatPath: join(state, "chat.jsonl"),
                      now: () => clock.now(),
                    }).handle,
                  }
                : {}),
            })
          : undefined;
      const dashboard = createDashboardApp({
        authenticate: createAuthenticator({
          entry: "dashboard",
          // The development proxy's key is made at start: its public half is the key set.
          settings: devProxy
            ? {
                ...settings,
                proxyAuth: { ...proxySettings, jwks: devProxy.jwks as never },
              }
            : settings,
          now,
        }),
        scheduler,
        store,
        stacks,
        stackNames: () => [...registry.keys()],
        orchestrator,
        clock,
        vault,
        blob: fsBlob({ root: blobConfig.root }),
        ...(proxySettings.recentAuth
          ? { recentAuth: proxySettings.recentAuth }
          : {}),
        assets: directoryAssets(options.dashboardAssets ?? UI_DIST),
        ...(options.logger ? { logger: options.logger } : {}),
      });
      const served = await serve(
        devProxy ? devProxy.handler(dashboard.fetch) : dashboard.fetch,
        config.dashboard.port,
      );
      closers.push(served);
      dashboardUrl = served.url;
    }
    return {
      url: api.url,
      ...(dashboardUrl ? { dashboardUrl } : {}),
      ...(dashboardUrl && config.dashboard?.chat
        ? { chatUrl: `${dashboardUrl}/_dev/chat` }
        : {}),
      servicesUrl: services.url,
      archives: paths.archives,
      registry,
      workflow,
      async close() {
        await (orchestrator as { close?: () => Promise<void> }).close?.();
        for (const served of closers.reverse()) await served.close();
      },
    };
  } catch (error) {
    for (const served of closers) await served.close();
    throw error;
  }
}
