import {
  type AdapterManifest,
  type AdapterSelection,
  deploymentValue,
  type InfraDescriptor,
  out,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** The environment binding that carries the archive bucket's name to the exporting role. */
export const AUDIT_BUCKET_BINDING = "SEIFERT_AUDIT_BUCKET";

export const selectionConfigSchema = z.strictObject({
  /**
   * Object Lock's default retention: `COMPLIANCE` (nobody, root included, can shorten it) or
   * `GOVERNANCE` (`s3:BypassGovernanceRetention` can). By default `COMPLIANCE` for a
   * `production` deployment, else `GOVERNANCE`.
   */
  retentionMode: z.enum(["COMPLIANCE", "GOVERNANCE"]).optional(),
  /** Days each object is locked; 365 by default. */
  retentionDays: z.number().int().min(1).max(36500).default(365),
  region: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .optional(),
  /** Emulator or VPC endpoint override: an origin. */
  endpoint: z.url().optional(),
  forcePathStyle: z.boolean().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: "audit-s3",
  kind: "audit",
  configSchema: selectionConfigSchema,
  capabilities: { writeOnce: true, objectLock: true },
  runtimes: ["node"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/audit-export`): a bucket created with Object Lock
 * (versioning on, default retention `retentionMode` for `retentionDays`), public access blocked,
 * TLS only, SSE-S3, and the `export` policy: `s3:PutObject` on `audit/*` and `decisions/*` only.
 * No role gets `s3:DeleteObject`, `s3:PutObjectRetention`, `s3:PutObjectLegalHold` or
 * `s3:BypassGovernanceRetention`; the exporter's writes are conditional (`If-None-Match: *`), so
 * an object is never replaced. The exporting role (steps) gets the bucket's name as
 * `SEIFERT_AUDIT_BUCKET`.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "audit-export",
    outputs: {
      bucket_name: "string",
      bucket_arn: "string",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => {
    const parsed = selectionConfigSchema.parse(config);
    return {
      name: deploymentValue("name"),
      tags: deploymentValue("tags"),
      protection: deploymentValue("protection"),
      retention_days: parsed.retentionDays,
      ...(parsed.retentionMode ? { retention_mode: parsed.retentionMode } : {}),
    };
  },
  resources: { primary: out("bucket_arn") },
  capabilities: {
    export: { primary: out("policies", "export", "primary") },
  },
  bindings: [
    {
      name: AUDIT_BUCKET_BINDING,
      kind: "env",
      purpose: "primary",
      capabilities: ["export"],
      value: out("bucket_name"),
    },
  ],
};

/** The audit archive of an AWS deployment: an S3 bucket with Object Lock. */
export function auditS3(
  config: SelectionConfig = {},
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config: selectionConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-audit-s3",
  };
}
