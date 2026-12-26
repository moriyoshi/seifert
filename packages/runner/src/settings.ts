import {
  NO_PLAN_ID,
  RECORD_ID,
  STACK_NAME_RULE,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/**
 * The runner's `SEIFERT_*` settings (ARCHITECTURE.md, "Runner"): the job's three values, which
 * the executor passes per run, and the image's and task definition's static settings. Every
 * `SEIFERT_*` variable must be one of these: an unknown one is refused rather than ignored, so a
 * misspelt setting cannot silently fall back to a default.
 */
const ROLE_ARN =
  /^arn:aws(?:-cn|-us-gov)?:iam::[0-9]{12}:role\/[\w+=,.@/-]{1,512}$/;
const KMS_ARN =
  /^arn:aws(?:-cn|-us-gov)?:kms:[a-z0-9-]+:[0-9]{12}:(?:key\/[0-9a-zA-Z-]{1,128}|alias\/[a-zA-Z0-9/_-]{1,256})$/;
const seconds = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

/** How the runner builds each `sources` key's adapter (the deployment's selections, for `fetch`). */
export const runnerSourcesSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9]*$/),
  z.strictObject({
    adapter: z.enum(["source-github-app", "source-s3"]),
    config: z.record(z.string(), z.unknown()),
  }),
);

const commonSettings = {
  /** The job, the stack and the plan (`-` for none): the executor's per-run values. */
  SEIFERT_JOB_ID: z.string().regex(RECORD_ID).max(80),
  SEIFERT_STACK: z.string().regex(STACK_NAME_RULE),
  SEIFERT_PLAN_ID: z.union([
    z.literal(NO_PLAN_ID),
    z.string().regex(RECORD_ID),
  ]),
  /** The deployment's region: the store, the bucket, the vault and the job role's STS. */
  SEIFERT_REGION: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/),
  /** JSON: `{ "<sources key>": { "adapter": "source-github-app" | "source-s3", "config": {...} } }`. */
  SEIFERT_SOURCES: z
    .string()
    .transform((text, ctx) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        ctx.addIssue({ code: "custom", message: "must be JSON" });
        return z.NEVER;
      }
    })
    .pipe(runnerSourcesSchema),
  SEIFERT_TERRAFORM: z
    .string()
    .startsWith("/")
    .default("/opt/seifert/bin/terraform"),
  SEIFERT_PROVIDER_MIRROR: z
    .string()
    .startsWith("/")
    .default("/opt/seifert/providers"),
  SEIFERT_WORK_ROOT: z.string().startsWith("/").default("/tmp/seifert"),
  /** The init program the handover runs the runner under as PID 1 (`handover.ts`, `INIT_ENV`). */
  SEIFERT_INIT: z.string().startsWith("/").optional(),
  /** The soft deadline's lead over the hard one (ARCHITECTURE.md, "Timeouts"). */
  SEIFERT_GRACE_SEC: seconds(0, 3600, 120),
  /**
   * A cancellation's grace before the hard stop. At most 90 s: ECS sends SIGKILL 120 s after
   * SIGTERM, and the hard stop, the kill grace (10 s) and the report must fit before it.
   */
  SEIFERT_CANCEL_GRACE_SEC: seconds(1, 90, 60),
  SEIFERT_LOCK_TIMEOUT_SEC: seconds(0, 3600, 300),
};

/** The AWS backends (the default): the job role, DynamoDB, S3 and KMS. */
export const awsRunnerSettingsSchema = z.strictObject({
  ...commonSettings,
  SEIFERT_BACKEND: z.literal("aws").default("aws"),
  /** The job role the runner assumes with its session tags (the `ecs-runner` module sets it). */
  SEIFERT_JOB_ROLE_ARN: z.string().regex(ROLE_ARN),
  SEIFERT_STORE_TABLE: z.string().regex(/^[A-Za-z0-9_.-]{3,255}$/),
  SEIFERT_BLOB_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  SEIFERT_VAULT_KEY_ID: z.string().regex(KMS_ARN),
  SEIFERT_VAULT_MAC_KEY_ID: z.string().regex(KMS_ARN),
  /**
   * An AWS emulator's origin (winterbaume in the opt-in integration test): STS, DynamoDB, S3
   * (path-style) and KMS are all asked there instead of AWS. No platform sets it.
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

/**
 * The standalone platform's backends (`SEIFERT_BACKEND=local`): the SQLite store, the blob
 * directory and the local vault's key file the standalone process uses. There is no job role and no
 * cloud: Terraform gets no credentials (the endpoint answers every request with an error) and the
 * caller-identity check is not made, so only stacks whose providers need no cloud credentials can
 * run. The standalone executor alone sets it; the aws platform never does.
 */
export const localRunnerSettingsSchema = z.strictObject({
  ...commonSettings,
  SEIFERT_BACKEND: z.literal("local"),
  SEIFERT_STORE_PATH: z.string().startsWith("/"),
  SEIFERT_BLOB_ROOT: z.string().startsWith("/"),
  SEIFERT_VAULT_KEY_FILE: z.string().startsWith("/"),
});

export const runnerSettingsSchema = z.union([
  awsRunnerSettingsSchema,
  localRunnerSettingsSchema,
]);
export type RunnerSettings = z.output<typeof runnerSettingsSchema>;
export type AwsRunnerSettings = z.output<typeof awsRunnerSettingsSchema>;
export type LocalRunnerSettings = z.output<typeof localRunnerSettingsSchema>;

export type SettingsResult =
  | { ok: true; settings: RunnerSettings }
  | { ok: false; issues: { path: string; message: string }[] };

/** Parse the environment's `SEIFERT_*` variables (and only those). */
export function parseRunnerSettings(
  environment: Readonly<Record<string, string | undefined>>,
): SettingsResult {
  const own = Object.fromEntries(
    Object.entries(environment).filter(
      ([name, value]) => name.startsWith("SEIFERT_") && value !== undefined,
    ),
  );
  const parsed = (
    own.SEIFERT_BACKEND === "local"
      ? localRunnerSettingsSchema
      : awsRunnerSettingsSchema
  ).safeParse(own);
  if (parsed.success) return { ok: true, settings: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join(".") || "SEIFERT_*",
      message:
        issue.code === "unrecognized_keys"
          ? `unknown settings ${issue.keys.join(", ")}`
          : issue.message,
    })),
  };
}
