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
  base64ToBytes,
  type Clock,
  CredentialVerificationError,
  type CredentialVerifier,
  type DeploymentConfig,
  type Executor,
  isInfraRef,
  JobWorkflow,
  type Logger,
  type ManagedReviewer,
  parseAuthSettings,
  parseStackRegistry,
  type RegistrySourceOptions,
  type RequestAuth,
  type Reviewer,
  randomIds,
  Scheduler,
  type SecretSource,
  type Source,
  type StackRegistry,
  systemClock,
  type TokenSigner,
  verdictKeysSchema,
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
import { create as httpReviewer } from "@moriyoshi/seifert-reviewer-http";
import {
  DEFAULT_BUNDLE_BYTES as LAMBDA_DEFAULT_BUNDLE_BYTES,
  create as lambdaReviewer,
} from "@moriyoshi/seifert-reviewer-lambda";
import { create as kmsSigner } from "@moriyoshi/seifert-signer-aws-kms";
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
 *   vault (`encrypt`), the executors (`find`, `status`, `cancel`; the Lambda executor's through
 *   the store) and the managed reviewers (`SEIFERT_REVIEWERS`, S11a, with the blob bucket for
 *   the plan JSON of their bundles);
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
const reviewersSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9]{0,31}$/),
  z.strictObject({
    adapter: z.enum(["reviewer-lambda", "reviewer-http"]),
    config: z.looseObject({
      timeoutSec: z.number().int().min(5).max(3600),
      auth: z.enum(["signature", "hmac"]),
      maxBundleBytes: z.number().int().positive().optional(),
    }),
  }),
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
  [ENV.reviewers]: json(reviewersSchema).optional(),
  [ENV.reviewerKeys]: json(z.record(z.string(), verdictKeysSchema)).optional(),
  [ENV.signerJwks]: json(
    z.strictObject({ keys: z.array(z.record(z.string(), z.unknown())) }),
  ).optional(),
  [ENV.apiUrl]: z.url().optional(),
  SEIFERT_SIGNER_KEY_ID: z.string().optional(),
  SEIFERT_NOTIFIER_EVENT_BUS: z.string().optional(),
  SEIFERT_AUDIT_BUCKET: z.string().optional(),
  SEIFERT_BLOB_BUCKET: z.string().optional(),
  [ENV.issuers]: json(z.array(z.unknown())).optional(),
  [ENV.proxyAuth]: json(z.record(z.string(), z.unknown())).optional(),
  /**
   * An AWS emulator's origin (winterbaume in the opt-in integration test), as the runner's: every
   * AWS service is asked there instead of AWS, S3 path-style. No platform module sets it.
   */
  SEIFERT_AWS_ENDPOINT: z
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        ["http:", "https:"].includes(url.protocol) &&
        url.origin === value.replace(/\/$/, "") &&
        !url.username &&
        !url.password
      );
    }, "must be an origin (scheme, host and port) with no path or credentials")
    .optional(),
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
  /** An endpoint origin override (an emulator). */
  endpoint?: string,
): SecretSource {
  return {
    async read(identifier) {
      const response = await awsRequest({
        service: "secretsmanager",
        region,
        url: `${(endpoint ?? `https://secretsmanager.${region}.amazonaws.com`).replace(/\/+$/, "")}/`,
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

/**
 * A managed reviewer from its adapter and selection config (S11a). Its request authentication is
 * resolved on the first request and kept: `auth: signature` uses the deployment's signer (the KMS
 * key, `signer`), `auth: hmac` reads the shared key from Secrets Manager (`keySecretArn`).
 * `reviewer-lambda` signs its `Invoke` with the function's credentials. The CLI's `seifert
 * reviewer eval` uses the same construction with the operator's credentials.
 */
export function managedReviewer(
  adapter: "reviewer-lambda" | "reviewer-http",
  config: Record<string, unknown>,
  dependencies: {
    credentials: () => AwsCredentials;
    environment: Readonly<Record<string, string | undefined>>;
    fetch?: typeof fetch;
    /** The deployment's signer, for `auth: signature`. */
    signer?: () => Promise<TokenSigner>;
    /** Secrets Manager endpoint override (an emulator). */
    secretsEndpoint?: string;
  },
): ManagedReviewer {
  const timeoutMs = Number(config.timeoutSec ?? 3600) * 1000;
  const fetchImpl = dependencies.fetch;
  const auth = async (): Promise<RequestAuth> => {
    if (config.auth === "signature") {
      if (!dependencies.signer)
        throw new Error("auth: signature needs the deployment's signer");
      return { kind: "signature", signer: await dependencies.signer() };
    }
    const arn = String(config.keySecretArn);
    const region = /^arn:[^:]+:secretsmanager:([a-z0-9-]+):/.exec(arn)?.[1];
    if (!region) throw new Error("auth: hmac needs keySecretArn");
    const key = base64ToBytes(
      (
        await secretsManagerSource(
          region,
          dependencies.credentials,
          fetchImpl,
          dependencies.secretsEndpoint,
        ).read(arn)
      ).trim(),
    );
    return { kind: "hmac", key };
  };
  const build = async (): Promise<Reviewer> =>
    adapter === "reviewer-lambda"
      ? lambdaReviewer(
          {
            ...(typeof config.functionName === "string" &&
            config.functionArn === undefined
              ? { functionName: config.functionName }
              : { functionArn: String(config.functionArn) }),
            ...(typeof config.endpoint === "string"
              ? { endpoint: config.endpoint }
              : {}),
          },
          {
            auth: await auth(),
            credentials: dependencies.credentials,
            environment: dependencies.environment,
            ...(fetchImpl ? { fetch: fetchImpl } : {}),
          },
        )
      : httpReviewer(
          { url: String(config.url) },
          { auth: await auth(), ...(fetchImpl ? { fetch: fetchImpl } : {}) },
        );
  let built: Promise<Reviewer> | undefined;
  const reviewer: Reviewer = {
    async request(delivery) {
      built ??= build();
      try {
        return await (await built).request(delivery);
      } catch (error) {
        built = undefined;
        return {
          accepted: false,
          reason: "transport",
          detail: `the reviewer's authentication could not be set up (${error instanceof Error ? error.message : "error"})`,
        };
      }
    },
  };
  return {
    reviewer,
    timeoutMs,
    ...(typeof config.maxBundleBytes === "number"
      ? { maxBundleBytes: config.maxBundleBytes }
      : adapter === "reviewer-lambda"
        ? { maxBundleBytes: LAMBDA_DEFAULT_BUNDLE_BYTES }
        : {}),
  };
}

/**
 * A managed reviewer of an aws deployment for `seifert reviewer eval` (S11a), with the operator's
 * credentials from `environment`. Its config must be literal (references are rendered by
 * Terraform, which the evaluation does not run).
 */
export function evaluationReviewer(
  deployment: DeploymentConfig,
  name: string,
  dependencies: {
    environment: Readonly<Record<string, string | undefined>>;
    fetch?: typeof fetch;
    /** For `auth: signature`: the key to sign with (the CLI's `--signer-jwk` or `--signer-key-id`). */
    signer?: () => Promise<TokenSigner>;
    /** A hosted reference reviewer's deployed function (`terraform output`; S11b). */
    functionArn?: string;
  },
): ManagedReviewer {
  const selection = deployment.reviewers?.[name];
  if (!selection)
    throw new Error(`no reviewer ${name} in the deployment's reviewers`);
  const id = selection.manifest.id;
  if (id !== "reviewer-lambda" && id !== "reviewer-http")
    throw new Error(
      `reviewers.${name}: the aws platform composes reviewer-lambda or reviewer-http, not ${id}`,
    );
  const own = selection.config as Record<string, unknown>;
  const hosted = id === "reviewer-lambda" && own.reference !== undefined;
  if (hosted && !dependencies.functionArn)
    throw new Error(
      `reviewers.${name} is a hosted reference reviewer: give its deployed function (--function-arn, from terraform output), or evaluate it locally (--local)`,
    );
  const config = hosted
    ? { ...own, functionArn: dependencies.functionArn }
    : own;
  const walk = (value: unknown): boolean =>
    isInfraRef(value) ||
    (Array.isArray(value)
      ? value.some(walk)
      : value !== null && typeof value === "object"
        ? Object.values(value).some(walk)
        : false);
  if (walk(config))
    throw new Error(
      `reviewers.${name}.config: the evaluation cannot resolve references; use literals`,
    );
  return managedReviewer(id, config, {
    credentials: credentialsOf(dependencies.environment),
    environment: dependencies.environment,
    ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
    ...(dependencies.signer ? { signer: dependencies.signer } : {}),
  });
}

/** A KMS signer by key ID with the environment's credentials (the CLI's `--signer-key-id`). */
export function evaluationSigner(
  keyId: string,
  environment: Readonly<Record<string, string | undefined>>,
  fetchImpl?: typeof fetch,
  /** An endpoint origin override (an emulator). */
  endpoint?: string,
): () => Promise<TokenSigner> {
  let signer: Promise<TokenSigner> | undefined;
  return () => {
    signer ??= kmsSigner(
      { keyId, ...(endpoint ? { endpoint } : {}) },
      {
        credentials: credentialsOf(environment),
        environment,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      },
    );
    return signer;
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
    url: env.SEIFERT_AWS_ENDPOINT
      ? `${new URL(env.SEIFERT_AWS_ENDPOINT).origin}/${bucket}/${key}`
      : `https://${bucket}.s3.${env.AWS_REGION}.amazonaws.com/${key}`,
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
    {
      sources: registrySources(env.SEIFERT_SOURCES),
      // The CLI checked each reviewer's evaluation when it compiled this registry; here only
      // the names (S11a).
      reviewers: Object.fromEntries(
        Object.keys(env.SEIFERT_REVIEWERS ?? {}).map((name) => [name, {}]),
      ),
    },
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
  // SEIFERT_AWS_ENDPOINT: each adapter's endpoint setting, S3 path-style.
  const emulator = env.SEIFERT_AWS_ENDPOINT
    ? new URL(env.SEIFERT_AWS_ENDPOINT).origin
    : undefined;
  const at = emulator ? { endpoint: emulator } : {};
  const atS3 = emulator ? { endpoint: emulator, forcePathStyle: true } : {};
  const registry = await loadRegistry(env, credentials, fetchImpl);
  const stacks = (name: string) => registry.get(name);
  const store = dynamoStore(
    { table: env.SEIFERT_STORE_TABLE, region, ...at },
    { ...aws, environment },
  );
  const secretSource = secretsManagerSource(
    region,
    credentials,
    fetchImpl,
    emulator,
  );
  const sources: Record<string, Source> = {};
  for (const [key, source] of Object.entries(env.SEIFERT_SOURCES))
    sources[key] =
      source.adapter === "source-github-app"
        ? githubSource(source.config as never, {
            secretSource,
            environment,
            ...(fetchImpl ? { fetch: fetchImpl } : {}),
          })
        : s3Source({ region, ...source.config, ...atS3 } as never, {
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
        { stateMachineArn: env.SEIFERT_STATE_MACHINE_ARN as string, ...at },
        { ...aws, environment },
      ),
      clock,
      vault: kmsVault(
        { keyId: env.SEIFERT_VAULT_KEY_ID as string, ...at },
        { ...aws, environment },
      ),
      verifier: stsCredentialVerifier({
        ...at,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      }),
      stackNames: () => [...registry.keys()],
      // S11a: managed reviewers' verdicts are checked against their keys; the signer's are public.
      ...(env.SEIFERT_REVIEWER_KEYS
        ? { reviewerKeys: env.SEIFERT_REVIEWER_KEYS }
        : {}),
      ...(env.SEIFERT_SIGNER_JWKS
        ? { signerJwks: env.SEIFERT_SIGNER_JWKS }
        : {}),
      // The plan viewer's and the logs' views (S10), when the function has the blob bucket.
      ...(env.SEIFERT_BLOB_BUCKET
        ? {
            blob: s3Blob(
              { bucket: env.SEIFERT_BLOB_BUCKET, region, ...atS3 },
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
              {
                ...executor.settings,
                maxTimeoutSec: executor.maxTimeoutSec,
                ...at,
              },
              { ...aws, environment, clock },
            )
          : // Lambda has no API for an invocation's state: the runner's records are its view.
            lambdaExecutor(
              {
                ...executor.settings,
                maxTimeoutSec: executor.maxTimeoutSec,
                ...at,
              },
              { ...aws, environment, clock, store },
            );
    const notifier = env.SEIFERT_NOTIFIER;
    const reviewers: Record<string, ManagedReviewer> = {};
    // The Review step signs requests with the deployment's KMS key (S11a, `auth: signature`).
    const signer = env.SEIFERT_SIGNER_KEY_ID
      ? evaluationSigner(
          env.SEIFERT_SIGNER_KEY_ID,
          environment,
          fetchImpl,
          emulator,
        )
      : undefined;
    for (const [name, reviewer] of Object.entries(env.SEIFERT_REVIEWERS ?? {}))
      reviewers[name] = managedReviewer(
        reviewer.adapter,
        { ...reviewer.config, ...at },
        {
          credentials,
          environment,
          ...(emulator ? { secretsEndpoint: emulator } : {}),
          ...(fetchImpl ? { fetch: fetchImpl } : {}),
          ...(signer ? { signer } : {}),
        },
      );
    runtime.steps = new JobWorkflow({
      store,
      scheduler,
      stacks,
      sources,
      // Managed reviews (S11a): the reviewers, the plan JSON their bundles are built from, and
      // where their verdicts go.
      ...(Object.keys(reviewers).length ? { reviewers } : {}),
      ...(env.SEIFERT_API_URL ? { apiUrl: env.SEIFERT_API_URL } : {}),
      deploymentName: env.SEIFERT_DEPLOYMENT,
      ...(env.SEIFERT_BLOB_BUCKET
        ? {
            blob: s3Blob(
              { bucket: env.SEIFERT_BLOB_BUCKET, region, ...atS3 },
              { ...aws, environment },
            ),
          }
        : {}),
      // The audit export after Finalize and the gate, when the deployment has an archive.
      ...(env.SEIFERT_AUDIT_BUCKET
        ? {
            auditExporter: new AuditExporter({
              store,
              clock,
              archive: auditS3(
                { bucket: env.SEIFERT_AUDIT_BUCKET, region, ...atS3 },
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
                      ...at,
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
        { stateMachineArn: env.SEIFERT_STATE_MACHINE_ARN as string, ...at },
        { ...aws, environment },
      ),
      vault: kmsVault(
        { keyId: env.SEIFERT_VAULT_KEY_ID as string, ...at },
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
        { stateMachineArn: env.SEIFERT_STATE_MACHINE_ARN as string, ...at },
        { ...aws, environment },
      ),
      clock,
      blob: s3Blob(
        { bucket: env.SEIFERT_BLOB_BUCKET as string, region, ...atS3 },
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
