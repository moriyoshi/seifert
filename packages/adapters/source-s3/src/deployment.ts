import {
  type AdapterManifest,
  type AdapterSelection,
  deploymentValue,
  type InfraDescriptor,
  isS3Prefix,
  out,
  s3BucketSchema,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

/** Selection settings: the bucket prefixes stacks may name, and request bounds. */
export const selectionConfigSchema = z.strictObject({
  /**
   * Where stack archives may live. The registry refuses a stack whose `source.key` is outside
   * them, and the IAM policies cover only them. Each bucket must have versioning enabled.
   */
  locations: z
    .array(
      z.strictObject({
        bucket: s3BucketSchema,
        prefix: z.string().refine(isS3Prefix, {
          message:
            "must be a key prefix of /-separated segments of letters, digits and !_.*'()- ending in /",
        }),
      }),
    )
    .min(1),
  region: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .optional(),
  /** Emulator or VPC endpoint override: an origin. */
  endpoint: z.url().optional(),
  /** Address buckets in the path (emulators); virtual-hosted otherwise. */
  forcePathStyle: z.boolean().optional(),
  /** Largest archive accepted, in bytes; 256 MiB by default. */
  maxArchiveBytes: z
    .number()
    .int()
    .min(1024)
    .max(2 ** 31)
    .optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  /** Bound on the whole download, body included (at most 300 s, the signing client's limit). */
  archiveTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

/** `mint` needs nothing: the runner reads the archive with its own role. */
export const manifest: AdapterManifest<SelectionConfig> = {
  id: "source-s3",
  kind: "source",
  configSchema: selectionConfigSchema,
  capabilities: { sourceKind: "s3" },
  runtimes: ["node"],
  requires: ["aws-credentials"],
  accessFreeCapabilities: ["mint"],
};

/**
 * HCL module contract (`infra/modules/aws/s3-source`): no resources (the buckets are the
 * operator's), only the policies over the configured locations. `resolve` is
 * `s3:GetBucketVersioning` on the buckets and `s3:GetObject` and `s3:GetObjectVersion` on the
 * prefixes (a HEAD without a version needs `GetObject`); `fetch` is `s3:GetObjectVersion` only, so
 * the runner can read nothing but named versions. TODO(S6): scope the runner's `fetch` to the
 * job's stack (`seifert:stack` session tag) once archive keys carry the stack name, and wire the
 * module into the generated root.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "s3-source",
    outputs: {
      object_arns: "string[]",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => ({
    name: deploymentValue("name"),
    tags: deploymentValue("tags"),
    locations: config.locations.map(({ bucket, prefix }) => ({
      bucket,
      prefix,
    })),
  }),
  resources: { primary: out("object_arns") },
  capabilities: {
    resolve: { primary: out("policies", "resolve", "primary") },
    mint: { primary: null },
    fetch: { primary: out("policies", "fetch", "primary") },
  },
  bindings: [],
};

/** An S3 source selection of an AWS deployment, keyed under `sources`. */
export function s3Source(
  config: SelectionConfig,
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config: selectionConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-source-s3",
  };
}
