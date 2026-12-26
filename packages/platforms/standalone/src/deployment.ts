import {
  type AdapterSelection,
  type DeploymentConfig,
  type DeploymentValidationIssue,
  FUNCTION_ROLES,
  type InfraDescriptor,
  isEnvRef,
  isS3Prefix,
  type PlatformManifest,
  type PlatformSelection,
  s3BucketSchema,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/**
 * The standalone platform (ARCHITECTURE.md, "Repository layout"): one Node process for local
 * development that serves the api role over HTTP on a loopback address and runs the job workflow
 * in process (`orchestrator-inprocess`), with `store-sqlite`, `blob-fs`, `vault-local` and the
 * local executor (`executor-local`: the runner as a child process, or the runner image through
 * docker). It has no cloud and no Terraform infrastructure (`infra-gen` answers not-applicable).
 *
 * Sources: stacks pull from a local, S3-compatible archive server the process serves on loopback
 * (`<stateDirectory>/archives/<bucket>/<key>`, versioned by content), through the real
 * `source-s3` adapter, so the runner pulls a pinned version through the Source port and nothing is
 * uploaded through the API (`localArchiveSource`). GitHub sources are refused (no App key handling
 * here).
 *
 * State: the process also serves a Terraform `http` backend (`<services>/_state/<stack>`, with
 * `LOCK`/`UNLOCK`), so stacks keep remote state; local state stays refused by the runner.
 */
export const PLATFORM_ID = "standalone";
/** The selection id of the standalone archive source (`localArchiveSource`). */
export const LOCAL_ARCHIVES_ID = "source-local-archives";
/** The standalone platform's notifier: events as JSON lines in `<stateDirectory>/events.jsonl`. */
export const LOCAL_EVENTS_ID = "notifier-local-events";

const role = z.enum(FUNCTION_ROLES);
export const configSchema = z.strictObject({
  roles: z.array(role).min(1),
  split: z.array(role),
  http: z.array(role).optional(),
  settings: z.partialRecord(role, z.object({}).passthrough()).optional(),
  /** Where the store, blobs, the vault key file, archives, state and run scratch live. */
  stateDirectory: z.string().startsWith("/"),
  /** The API's loopback port (0: any free port). */
  port: z.number().int().min(0).max(65535).default(8080),
  /** The archive and state server's loopback port (0: any free port). */
  servicesPort: z.number().int().min(0).max(65535).default(0),
  /**
   * An STS-compatible endpoint the API validates lent credentials against (S8): an emulator, or
   * a regional STS URL. Without it the standalone API refuses credential supplies.
   */
  sts: z.strictObject({ endpoint: z.url() }).optional(),
  /**
   * The dashboard (S10) on its own loopback port (0: any free port). With `proxyAuth.preset: dev`
   * the platform's development proxy signs users in: `devUsers` names each user and the claims
   * the proxy asserts for them. Only on loopback, and the aws platform refuses the `dev` preset.
   */
  dashboard: z
    .strictObject({
      port: z.number().int().min(0).max(65535).default(8081),
      devUsers: z
        .record(
          z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
          z.record(z.string(), z.unknown()),
        )
        .optional(),
      /**
       * A development chat room at `/_dev/chat`: the notifier's events as Seifert's messages,
       * approvals through the dashboard's API as the signed-in user. Needs the development proxy
       * and `notifier-local-events`.
       */
      chat: z.boolean().optional(),
    })
    .optional(),
});
export type Config = z.input<typeof configSchema>;

const SUPPORTED: Record<string, readonly string[]> = {
  store: ["store-sqlite"],
  orchestrator: ["orchestrator-inprocess"],
  executors: ["executor-local"],
  sources: [LOCAL_ARCHIVES_ID],
  blob: ["blob-fs"],
  vault: ["vault-local"],
  notifier: [LOCAL_EVENTS_ID],
  reviewers: ["reviewer-http"],
  signer: ["signer-secret"],
};

export function deploymentIssues(
  deployment: DeploymentConfig,
): DeploymentValidationIssue[] {
  const issues: DeploymentValidationIssue[] = [];
  const parsed = configSchema.safeParse(deployment.platform.config);
  if (!parsed.success)
    return parsed.error.issues.map((issue) => ({
      path: ["platform", "config", ...issue.path.map(String)].join("."),
      message: issue.message,
    }));
  for (const required of ["api", "steps", "runner"] as const)
    if (!parsed.data.roles.includes(required))
      issues.push({
        path: "platform.config.roles",
        message: `The standalone platform runs the ${required} role`,
      });
  if (parsed.data.roles.includes("reviewer"))
    issues.push({
      path: "platform.config.roles",
      message:
        "The standalone platform hosts no reviewer function: run the reference reviewer with seifert reviewer serve and name its endpoint in reviewers with reviewer-http",
    });
  const serving = parsed.data.roles.includes("dashboard");
  if (serving !== (parsed.data.dashboard !== undefined))
    issues.push({
      path: "platform.config.dashboard",
      message: serving
        ? "The dashboard role needs platform.config.dashboard (its loopback port)"
        : "platform.config.dashboard serves the dashboard role: add it to roles",
    });
  const preset = (deployment.proxyAuth as { preset?: string } | undefined)
    ?.preset;
  const devUsers = parsed.data.dashboard?.devUsers;
  if (serving && preset === "dev" && !devUsers)
    issues.push({
      path: "platform.config.dashboard.devUsers",
      message:
        "The dev preset signs in the users listed here: name at least one",
    });
  if (parsed.data.dashboard?.chat && !devUsers)
    issues.push({
      path: "platform.config.dashboard.chat",
      message:
        "The chat room signs people in through the development proxy: set devUsers (proxyAuth.preset: dev)",
    });
  if (
    parsed.data.dashboard?.chat &&
    deployment.notifier?.manifest.id !== LOCAL_EVENTS_ID
  )
    issues.push({
      path: "platform.config.dashboard.chat",
      message:
        "The chat room shows the notifier's events: use localEventsNotifier() as the notifier",
    });
  if (devUsers && preset !== "dev")
    issues.push({
      path: "platform.config.dashboard.devUsers",
      message: "Only with proxyAuth.preset: dev (the development proxy)",
    });
  if (serving && (preset === "aws-alb" || preset === "aws-verified-access"))
    issues.push({
      path: "proxyAuth.preset",
      message: `The standalone platform has no ${preset} in front of it: use dev, or a proxy you run (generic)`,
    });
  const check = (path: string, id: string, slot: string) => {
    const allowed = SUPPORTED[slot];
    if (allowed && !allowed.includes(id))
      issues.push({
        path,
        message: `The standalone platform composes ${allowed.join(" or ")} here, not ${id}`,
      });
  };
  for (const slot of ["store", "orchestrator", "blob", "vault"])
    check(
      slot,
      (deployment as unknown as Record<string, { manifest: { id: string } }>)[
        slot
      ]?.manifest.id ?? "",
      slot,
    );
  if (deployment.notifier)
    check("notifier", deployment.notifier.manifest.id, "notifier");
  for (const [key, selection] of Object.entries(deployment.reviewers ?? {})) {
    check(`reviewers.${key}`, selection.manifest.id, "reviewers");
    const own = (selection.config ?? {}) as {
      keySecretArn?: unknown;
      auth?: unknown;
    };
    if (own.keySecretArn !== undefined)
      issues.push({
        path: `reviewers.${key}.config.keySecretArn`,
        message:
          "The standalone platform has no Secrets Manager: give the HMAC key as a runtime value (key: env(...))",
      });
    if (own.auth === "signature" && deployment.signer === undefined)
      issues.push({
        path: `reviewers.${key}.config.auth`,
        message:
          "auth: signature signs requests with the deployment's signer: add signer (secretSigner({ secret: env(...) })), or use auth: hmac",
      });
  }
  if (deployment.signer) {
    check("signer", deployment.signer.manifest.id, "signer");
    const binding = deployment.signer.infra.bindings.find(
      (b) => b.purpose === "primary",
    );
    if (
      deployment.signer.manifest.id === "signer-secret" &&
      !(binding && isEnvRef(binding.value))
    )
      issues.push({
        path: "signer",
        message:
          "The standalone platform reads the signing key from the runtime environment: secretSigner({ secret: env(...) })",
      });
  }
  for (const slot of ["audit"])
    if ((deployment as unknown as Record<string, unknown>)[slot] !== undefined)
      issues.push({
        path: slot,
        message: `The standalone platform does not compose a ${slot}`,
      });
  for (const [key, selection] of Object.entries(deployment.executors))
    check(`executors.${key}`, selection.manifest.id, "executors");
  for (const [key, selection] of Object.entries(deployment.sources)) {
    check(`sources.${key}`, selection.manifest.id, "sources");
  }
  return issues;
}

const archiveSourceConfig = z.strictObject({
  /** Buckets (directories under `<stateDirectory>/archives/`) and key prefixes stacks may name. */
  locations: z
    .array(
      z.strictObject({
        bucket: s3BucketSchema,
        prefix: z.string().refine(isS3Prefix, {
          message: "must be a key prefix of /-separated segments ending in /",
        }),
      }),
    )
    .min(1),
});

/**
 * The standalone platform's source: `source-s3`'s code against the platform's own archive server
 * (no cloud, so no AWS credentials or module). Its kind is `s3`: stacks name a bucket and a key,
 * and every job pins a version. Only the standalone platform composes it; the aws platform refuses
 * it at `sources.<key>`.
 */
export function localArchiveSource(config: {
  locations: { bucket: string; prefix: string }[];
}): AdapterSelection {
  return {
    manifest: {
      id: LOCAL_ARCHIVES_ID,
      kind: "source",
      configSchema: archiveSourceConfig,
      capabilities: { sourceKind: "s3" },
      runtimes: ["node"],
      requires: ["long-lived-process"],
    },
    infra: {
      module: { provider: "local", component: "local-archives", outputs: {} },
      inputs: () => ({}),
      resources: { primary: "local" },
      capabilities: {
        resolve: { primary: null },
        mint: { primary: null },
        fetch: { primary: null },
      },
      bindings: [],
    },
    config: archiveSourceConfig.parse(config),
    runtimeModule: "@moriyoshi/seifert-source-s3",
  };
}

/**
 * The standalone platform's notifier (no cloud): each approval and job event appended once (by
 * its id) as a JSON line to `<stateDirectory>/events.jsonl`, for local tools to follow.
 */
export function localEventsNotifier(): AdapterSelection {
  return {
    manifest: {
      id: LOCAL_EVENTS_ID,
      kind: "notifier",
      configSchema: z.strictObject({}),
      capabilities: { delivery: "at-least-once" },
      runtimes: ["node"],
      requires: ["writable-filesystem"],
    },
    infra: {
      module: { provider: "local", component: "local-events", outputs: {} },
      inputs: () => ({}),
      resources: { primary: "local" },
      capabilities: { publish: { primary: null } },
      bindings: [],
    },
    config: {},
    runtimeModule: "@moriyoshi/seifert-platform-standalone",
  };
}

export const manifest: PlatformManifest<Config> = {
  id: PLATFORM_ID,
  kind: "platform",
  runtime: "node",
  compute: "long-lived",
  configSchema,
  capabilities: {},
  runtimes: ["node"],
  requires: [],
  provides: [
    "writable-filesystem",
    "long-lived-process",
    "shared-process-state",
  ],
  authorization: "none",
  // vault-local's key arrives as a runtime environment value, never in generated files.
  valueSecrets: "external",
  bindingKinds: ["env", "secret"],
  configReferenceKinds: ["env"],
  reservedBindings: [],
  deploymentIssues,
};

/** No Terraform: everything runs in the one process. */
export const infra: InfraDescriptor<Config> = {
  module: { provider: "local", component: "standalone", outputs: {} },
  inputs: () => ({}),
  resources: {},
  capabilities: {},
  bindings: [],
};

export function standalonePlatform(config: Config): PlatformSelection {
  return {
    manifest: manifest as PlatformManifest,
    infra: infra as InfraDescriptor<unknown>,
    config: configSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-platform-standalone",
  };
}
