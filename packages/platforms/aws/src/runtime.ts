import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { create as auditS3 } from "@moriyoshi/seifert-audit-s3";
import {
  type AwsCredentials,
  awsRequest,
  StsError,
  stsVerifier,
} from "@moriyoshi/seifert-aws-signing";
import { create as s3Blob } from "@moriyoshi/seifert-blob-s3";
import {
  AuditExporter,
  type Clock,
  CredentialVerificationError,
  type CredentialVerifier,
  type Executor,
  JobWorkflow,
  type Logger,
  parseAuthSettings,
  parseStackRegistry,
  type RegistrySourceOptions,
  randomIds,
  Scheduler,
  type SecretSource,
  type Source,
  type StackRegistry,
  systemClock,
} from "@moriyoshi/seifert-core";
import { create as ecsExecutor } from "@moriyoshi/seifert-executor-ecs";
import { create as lambdaExecutor } from "@moriyoshi/seifert-executor-lambda";
import {
  assetContentType,
  createApiApp,
  createAuthenticator,
  createDashboardApp,
  type DashboardAssets,
} from "@moriyoshi/seifert-http";
import { create as eventBridgeNotifier } from "@moriyoshi/seifert-notifier-eventbridge";
import { create as githubPrNotifier } from "@moriyoshi/seifert-notifier-github-pr";
import { create as sfnOrchestrator } from "@moriyoshi/seifert-orchestrator-sfn";
import { create as githubSource } from "@moriyoshi/seifert-source-github-app";
import { create as s3Source } from "@moriyoshi/seifert-source-s3";
import { create as dynamoStore } from "@moriyoshi/seifert-store-dynamodb";
import { create as kmsVault } from "@moriyoshi/seifert-vault-kms";
import type { Hono } from "hono";
import { z } from "zod";
import { ENV } from "./deployment.js";

/**
 * The deployed runtime of the aws platform (errtraq's `constructDeployedStack` in Seifert's
 * form): it reads the environment the platform's module set (`deployment.ts`) and builds each
 * role's app from the adapters the platform composes. Unknown or malformed settings fail the
 * function's start, naming the variable; nothing falls back to a default that changes behavior.
 *
 * - `api`: the Bearer-JWS API (`createApiApp`) over the issuers, the scheduler (with the sources
 *   for `resolve`), the registry and `orchestrator-sfn`;
 * - `steps`: `JobWorkflow` over the store, the scheduler, the registry, the sources (`mint`), the
 *   vault (`encrypt`) and the executors (`find`, `status`, `cancel`; the Lambda executor's through
 *   the store);
 * - `dashboard` (S10): the dashboard BFF (`createDashboardApp`) over the same scheduler, store,
 *   registry and orchestrator, with the blob store for plans and logs, and the SPA's built files
 *   from the function's own bundle (`ui/`, next to `index.mjs`).
 */
const json = <T extends z.ZodType>(schema: T) =>
  z
    .string()
    .transform((text, ctx) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        ctx.addIssue({ code: "custom", message: "must be JSON" });
        return z.NEVER;
      }
    })
    .pipe(schema);
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
const sourcesSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9]*$/),
  z.strictObject({
    adapter: z.enum(["source-github-app", "source-s3"]),
    config: z.record(z.string(), z.unknown()),
  }),
);
const executorsSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9]*$/),
  z.discriminatedUnion("adapter", [
    z.strictObject({
      adapter: z.literal("executor-ecs"),
      settings: json(
        z.strictObject({
          cluster: z.string(),
          taskDefinition: z.string(),
          containerName: z.string(),
          subnets: z.array(z.string()),
          securityGroups: z.array(z.string()),
        }),
      ),
      maxTimeoutSec: z.number().int().positive(),
    }),
    z.strictObject({
      adapter: z.literal("executor-lambda"),
      settings: json(z.strictObject({ functionName: z.string() })),
      maxTimeoutSec: z.number().int().positive(),
    }),
  ]),
);
const ROLE_LIST = z
  .string()
  .transform((text) => text.split(","))
  .pipe(z.array(z.enum(["api", "steps", "dashboard"])).min(1));

export const runtimeEnvironmentSchema = z.looseObject({
  [ENV.roles]: ROLE_LIST,
  [ENV.deployment]: z.string().min(1),
  AWS_REGION: z.string().regex(REGION),
  SEIFERT_STORE_TABLE: z.string().min(3),
  [ENV.registry]: z
    .string()
    .regex(
      /^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\/registry\/[0-9a-f]{64}\.json$/,
    ),
  [ENV.registrySha256]: z.string().regex(/^[0-9a-f]{64}$/),
  [ENV.sources]: json(sourcesSchema),
  [ENV.backstopMargin]: z.coerce.number().int().min(60_000).optional(),
  SEIFERT_VAULT_KEY_ID: z.string().optional(),
  SEIFERT_STATE_MACHINE_ARN: z.string().optional(),
  [ENV.executors]: json(executorsSchema).optional(),
  [ENV.notifier]: json(
    z.strictObject({
      adapter: z.enum(["notifier-eventbridge", "notifier-github-pr"]),
      config: z.record(z.string(), z.unknown()),
    }),
  ).optional(),
  SEIFERT_NOTIFIER_EVENT_BUS: z.string().optional(),
  SEIFERT_AUDIT_BUCKET: z.string().optional(),
  SEIFERT_BLOB_BUCKET: z.string().optional(),
  [ENV.issuers]: json(z.array(z.unknown())).optional(),
  [ENV.proxyAuth]: json(z.record(z.string(), z.unknown())).optional(),
});
export type RuntimeEnvironment = z.output<typeof runtimeEnvironmentSchema>;

export function parseRuntimeEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): RuntimeEnvironment {
  const parsed = runtimeEnvironmentSchema.safeParse(environment);
  if (!parsed.success)
    throw new Error(
      `seifert: refusing to start: ${parsed.error.issues.map((i) => `${i.path.join(".") || "environment"}: ${i.message}`).join("; ")}`,
    );
  const env = parsed.data;
  const need = (name: string, role: string) => {
    if (!env.SEIFERT_ROLES.includes(role as never)) return;
    if ((env as Record<string, unknown>)[name] === undefined)
      throw new Error(
        `seifert: refusing to start: ${name}: required by the ${role} role`,
      );
  };
  need("SEIFERT_STATE_MACHINE_ARN", "api");
  need("SEIFERT_STATE_MACHINE_ARN", "steps");
  need(ENV.issuers, "api");
  need("SEIFERT_VAULT_KEY_ID", "steps");
  // The API encrypts lent credentials (S8).
  need("SEIFERT_VAULT_KEY_ID", "api");
  need(ENV.executors, "steps");
  need(ENV.proxyAuth, "dashboard");
  need("SEIFERT_STATE_MACHINE_ARN", "dashboard");
  need("SEIFERT_BLOB_BUCKET", "dashboard");
  if (
    env.SEIFERT_ROLES.includes("steps") &&
    env.SEIFERT_NOTIFIER?.adapter === "notifier-eventbridge" &&
    env.SEIFERT_NOTIFIER_EVENT_BUS === undefined
  )
    throw new Error(
      "seifert: refusing to start: SEIFERT_NOTIFIER_EVENT_BUS: required by notifier-eventbridge",
    );
  return env;
}

/**
 * The API's validation of lent credentials (S8): STS in the stack's region over fetch and SigV4,
 * with STS's refusals as `CredentialVerificationError` (their code only).
 */
export function stsCredentialVerifier(
  options: { endpoint?: string; fetch?: typeof fetch } = {},
): CredentialVerifier {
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

export interface RuntimeDependencies {
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: Logger;
  /** The dashboard's built files (default: `ui/` next to the bundle). */
  assets?: DashboardAssets;
}

function credentialsOf(
  environment: Readonly<Record<string, string | undefined>>,
): () => AwsCredentials {
  return () => ({
    accessKeyId: environment.AWS_ACCESS_KEY_ID ?? "",
    secretAccessKey: environment.AWS_SECRET_ACCESS_KEY ?? "",
    ...(environment.AWS_SESSION_TOKEN
      ? { sessionToken: environment.AWS_SESSION_TOKEN }
      : {}),
  });
}

/** Secrets Manager `GetSecretValue` (the GitHub App's key), over fetch and SigV4. */
export function secretsManagerSource(
  region: string,
  credentials: () => AwsCredentials,
  fetchImpl?: typeof fetch,
): SecretSource {
  return {
    async read(identifier) {
      const response = await awsRequest({
        service: "secretsmanager",
        region,
        url: `https://secretsmanager.${region}.amazonaws.com/`,
        method: "POST",
        protocol: "json",
        credentials,
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": "secretsmanager.GetSecretValue",
        },
        body: JSON.stringify({ SecretId: identifier }),
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      });
      const body = (await response.json()) as { SecretString?: unknown };
      if (typeof body.SecretString !== "string")
        throw new Error(`secret ${identifier} has no SecretString`);
      return body.SecretString;
    },
  };
}

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** The registry source options from `SEIFERT_SOURCES` (adapter to kind, S3 locations). */
function registrySources(
  sources: RuntimeEnvironment["SEIFERT_SOURCES"],
): Record<string, RegistrySourceOptions> {
  return Object.fromEntries(
    Object.entries(sources).map(([key, source]) => [
      key,
      source.adapter === "source-s3"
        ? {
            kind: "s3" as const,
            locations: (source.config.locations ?? []) as {
              bucket: string;
              prefix: string;
            }[],
          }
        : { kind: "github" as const },
    ]),
  );
}

/**
 * Read the compiled stack registry: the content-addressed object `SEIFERT_REGISTRY`, whose
 * SHA-256 must be `SEIFERT_REGISTRY_SHA256`, parsed again with the deployment's sources.
 */
export async function loadRegistry(
  env: RuntimeEnvironment,
  credentials: () => AwsCredentials,
  fetchImpl?: typeof fetch,
): Promise<StackRegistry> {
  const location = /^s3:\/\/([^/]+)\/(.+)$/.exec(env.SEIFERT_REGISTRY);
  if (!location) throw new Error(`${ENV.registry}: not an s3:// location`);
  const [, bucket, key] = location as unknown as [string, string, string];
  const response = await awsRequest({
    service: "s3",
    region: env.AWS_REGION,
    url: `https://${bucket}.s3.${env.AWS_REGION}.amazonaws.com/${key}`,
    method: "GET",
    protocol: "s3",
    credentials,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = hex(await crypto.subtle.digest("SHA-256", bytes));
  if (digest !== env.SEIFERT_REGISTRY_SHA256)
    throw new Error(
      `the stack registry ${env.SEIFERT_REGISTRY} has SHA-256 ${digest}, not ${env.SEIFERT_REGISTRY_SHA256}`,
    );
  const parsed = parseStackRegistry(
    JSON.parse(new TextDecoder().decode(bytes)),
    { sources: registrySources(env.SEIFERT_SOURCES) },
  );
  if (!parsed.ok)
    throw new Error(
      `the stack registry is invalid: ${parsed.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
    );
  return parsed.registry;
}

export interface DeployedRuntime {
  roles: readonly ("api" | "steps" | "dashboard")[];
  api?: Hono;
  steps?: JobWorkflow;
  dashboard?: Hono;
}

/** Build the roles this function serves (`SEIFERT_ROLES`) from its environment. */
export async function deployedRuntime(
  environment: Readonly<Record<string, string | undefined>>,
  dependencies: RuntimeDependencies = {},
): Promise<DeployedRuntime> {
  const env = parseRuntimeEnvironment(environment);
  const region = env.AWS_REGION;
  const credentials = credentialsOf(environment);
  const fetchImpl = dependencies.fetch;
  const clock = dependencies.clock ?? systemClock;
  const aws = { credentials, ...(fetchImpl ? { fetch: fetchImpl } : {}) };
  const registry = await loadRegistry(env, credentials, fetchImpl);
  const stacks = (name: string) => registry.get(name);
  const store = dynamoStore(
    { table: env.SEIFERT_STORE_TABLE, region },
    { ...aws, environment },
  );
  const secretSource = secretsManagerSource(region, credentials, fetchImpl);
  const sources: Record<string, Source> = {};
  for (const [key, source] of Object.entries(env.SEIFERT_SOURCES))
    sources[key] =
      source.adapter === "source-github-app"
        ? githubSource(source.config as never, {
            secretSource,
            environment,
            ...(fetchImpl ? { fetch: fetchImpl } : {}),
          })
        : s3Source({ region, ...source.config } as never, {
            ...aws,
            environment,
          });
  const scheduler = new Scheduler({
    store,
    clock,
    ids: randomIds,
    sources,
    ...(env.SEIFERT_BACKSTOP_MARGIN_MS === undefined
      ? {}
      : { backstopMarginMs: env.SEIFERT_BACKSTOP_MARGIN_MS }),
    credentialSlots: (name) =>
      registry.get(name)?.credentials.slots.map((slot) => slot.id) ?? [],
  });
  const runtime: DeployedRuntime = { roles: env.SEIFERT_ROLES };
  if (env.SEIFERT_ROLES.includes("api")) {
    const authenticate = createAuthenticator({
      entry: "api",
      settings: parseAuthSettings(
        { issuers: env.SEIFERT_ISSUERS },
        { deploymentName: env.SEIFERT_DEPLOYMENT },
      ),
      now: () => Math.floor(clock.now() / 1000),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      ...(dependencies.logger ? { logger: dependencies.logger } : {}),
    });
    runtime.api = createApiApp({
      authenticate,
      scheduler,
      store,
      stacks,
      orchestrator: sfnOrchestrator(
        { stateMachineArn: env.SEIFERT_STATE_MACHINE_ARN as string },
        { ...aws, environment },
      ),
      clock,
      vault: kmsVault(
        { keyId: env.SEIFERT_VAULT_KEY_ID as string },
        { ...aws, environment },
      ),
      verifier: stsCredentialVerifier(fetchImpl ? { fetch: fetchImpl } : {}),
      stackNames: () => [...registry.keys()],
      // The plan viewer's and the logs' views (S10), when the function has the blob bucket.
      ...(env.SEIFERT_BLOB_BUCKET
        ? {
            blob: s3Blob(
              { bucket: env.SEIFERT_BLOB_BUCKET, region },
              { ...aws, environment },
            ),
          }
        : {}),
      ...(dependencies.logger ? { logger: dependencies.logger } : {}),
    });
  }
  if (env.SEIFERT_ROLES.includes("steps")) {
    const executors: Record<string, Executor> = {};
    for (const [key, executor] of Object.entries(env.SEIFERT_EXECUTORS ?? {}))
      executors[key] =
        executor.adapter === "executor-ecs"
          ? ecsExecutor(
              { ...executor.settings, maxTimeoutSec: executor.maxTimeoutSec },
              { ...aws, environment, clock },
            )
          : // Lambda has no API for an invocation's state: the runner's records are its view.
            lambdaExecutor(
              { ...executor.settings, maxTimeoutSec: executor.maxTimeoutSec },
              { ...aws, environment, clock, store },
            );
    const notifier = env.SEIFERT_NOTIFIER;
    runtime.steps = new JobWorkflow({
      store,
      scheduler,
      stacks,
      sources,
      // The audit export after Finalize and the gate, when the deployment has an archive.
      ...(env.SEIFERT_AUDIT_BUCKET
        ? {
            auditExporter: new AuditExporter({
              store,
              clock,
              archive: auditS3(
                { bucket: env.SEIFERT_AUDIT_BUCKET, region },
                { ...aws, environment },
              ),
            }),
          }
        : {}),
      ...(notifier
        ? {
            notifier:
              notifier.adapter === "notifier-eventbridge"
                ? eventBridgeNotifier(
                    {
                      ...(notifier.config as Record<string, unknown>),
                      busArn: env.SEIFERT_NOTIFIER_EVENT_BUS as string,
                    } as never,
                    { ...aws, environment },
                  )
                : githubPrNotifier(notifier.config as never, {
                    secretSource,
                    environment,
                    clock,
                    ...(fetchImpl ? { fetch: fetchImpl } : {}),
                  }),
          }
        : {}),
      // GateWait resumes its own wait through Step Functions (`SendTaskSuccess`).
      orchestrator: sfnOrchestrator(
        { stateMachineArn: env.SEIFERT_STATE_MACHINE_ARN as string },
        { ...aws, environment },
      ),
      vault: kmsVault(
        { keyId: env.SEIFERT_VAULT_KEY_ID as string },
        { ...aws, environment },
      ),
      executors,
      clock,
      ...(dependencies.logger ? { logger: dependencies.logger } : {}),
    });
  }
  if (env.SEIFERT_ROLES.includes("dashboard")) {
    const settings = parseAuthSettings(
      { proxyAuth: env.SEIFERT_PROXY_AUTH },
      { deploymentName: env.SEIFERT_DEPLOYMENT },
    );
    const authenticate = createAuthenticator({
      entry: "dashboard",
      settings,
      now: () => Math.floor(clock.now() / 1000),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      ...(dependencies.logger ? { logger: dependencies.logger } : {}),
    });
    runtime.dashboard = createDashboardApp({
      authenticate,
      scheduler,
      store,
      stacks,
      stackNames: () => [...registry.keys()],
      orchestrator: sfnOrchestrator(
        { stateMachineArn: env.SEIFERT_STATE_MACHINE_ARN as string },
        { ...aws, environment },
      ),
      clock,
      blob: s3Blob(
        { bucket: env.SEIFERT_BLOB_BUCKET as string, region },
        { ...aws, environment },
      ),
      ...(settings.proxyAuth?.recentAuth
        ? { recentAuth: settings.proxyAuth.recentAuth }
        : {}),
      assets: dependencies.assets ?? bundledAssets(),
      ...(dependencies.logger ? { logger: dependencies.logger } : {}),
    });
  }
  return runtime;
}

/**
 * The SPA's built files from the function's own bundle: `ui/` next to the handler's `index.mjs`
 * (`seifert build` puts them there), read once each and kept in memory.
 */
export function bundledAssets(
  root: string = fileURLToPath(new URL("./ui/", import.meta.url)),
): DashboardAssets {
  const cache = new Map<
    string,
    Promise<{ body: Uint8Array; contentType: string } | null>
  >();
  return {
    get(path) {
      // Only `index.html` and `assets/<file>` (the BFF checks the shape too).
      if (
        path !== "index.html" &&
        !/^assets\/[A-Za-z0-9._-]{1,128}$/.test(path)
      )
        return Promise.resolve(null);
      let file = cache.get(path);
      if (!file) {
        file = readFile(join(root, path)).then(
          (body) => ({
            body: new Uint8Array(body),
            contentType: assetContentType(path),
          }),
          () => null,
        );
        cache.set(path, file);
      }
      return file;
    },
  };
}
