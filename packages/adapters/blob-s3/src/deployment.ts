import {
  type AdapterManifest,
  type AdapterSelection,
  deploymentValue,
  type InfraDescriptor,
  out,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** The environment binding that carries the bucket's name from the module to the roles. */
export const BLOB_BUCKET_BINDING = "SEIFERT_BLOB_BUCKET";

const days = z.number().int().min(1).max(36500);
export const selectionConfigSchema = z.strictObject({
  region: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .optional(),
  /** Emulator or VPC endpoint override: an origin. */
  endpoint: z.url().optional(),
  forcePathStyle: z.boolean().optional(),
  /** Largest object accepted, in bytes; 256 MiB by default (one `PutObject`, no multipart). */
  maxObjectBytes: z
    .number()
    .int()
    .min(1024)
    .max(2 ** 31)
    .optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  /** Bound on a whole upload or download (at most 300 s, the signing client's limit). */
  transferTimeoutMs: z.number().int().min(1).max(300000).optional(),
  /**
   * Days an overwritten object's previous version is kept, per prefix: `plans` 1 and `jobs` 30 by
   * default (plan files hold sensitive values).
   */
  noncurrentVersionRetentionDays: z
    .strictObject({ plans: days.optional(), jobs: days.optional() })
    .optional(),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: "blob-s3",
  kind: "blob",
  configSchema: selectionConfigSchema,
  capabilities: { versioned: true },
  runtimes: ["node"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/s3`): the versioned, private bucket with the `plans/`
 * and `jobs/` prefixes. `read` (api, dashboard, steps) reads both prefixes. The runner's
 * `job-read` and `job-write` cover `plans/${aws:PrincipalTag/seifert:plan}/` and
 * `jobs/${aws:PrincipalTag/seifert:job}/` only, and nothing when the tag is absent; `job-read`
 * includes `s3:ListBucket` on those prefixes so a missing object answers 404, not 403.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "s3",
    outputs: {
      bucket_name: "string",
      bucket_arn: "string",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => ({
    name: deploymentValue("name"),
    tags: deploymentValue("tags"),
    protection: deploymentValue("protection"),
    ...(config.noncurrentVersionRetentionDays
      ? {
          noncurrent_version_retention_days: {
            ...config.noncurrentVersionRetentionDays,
          },
        }
      : {}),
  }),
  resources: { primary: out("bucket_arn") },
  capabilities: {
    read: { primary: out("policies", "read", "primary") },
    "job-read": { primary: out("policies", "job-read", "primary") },
    "job-write": { primary: out("policies", "job-write", "primary") },
  },
  bindings: [
    {
      name: BLOB_BUCKET_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("bucket_name"),
    },
  ],
};

/** The blob selection of an AWS deployment: the bucket created by the deployment. */
export function s3Blob(
  config: SelectionConfig = {},
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config: selectionConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-blob-s3",
  };
}
