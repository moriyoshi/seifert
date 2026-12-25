// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/stack-schema.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import { z } from "zod";
import {
  type AdapterSelection,
  type DeploymentConfig,
  type DeploymentValidationIssue,
  type DeploymentView,
  ENVIRONMENT_FEATURES,
  FUNCTION_ROLES,
  type InfraValue,
  isOutputRef,
  type OutputType,
  PORT_KINDS,
  type PortKind,
  REF,
} from "./deployment-model.js";
import { executorCapabilitySchemas } from "./executor.js";
import { parseDuration } from "./stack-registry.js";

const role = z.enum(FUNCTION_ROLES);
const portKind = z.enum(PORT_KINDS);
const name = z.string().regex(/^[a-z][a-z0-9_-]*$/);
/** A key of a keyed slot (`executors`, `sources`): no hyphen, so `executor-<key>` stays unambiguous. */
const slotKey = z.string().regex(/^[a-z][a-z0-9]*$/);
const refName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine((value) => value !== "__proto__", "Reserved identifier __proto__");
const outputType: z.ZodType<OutputType> = z.lazy(() =>
  z.union([
    z.enum(["string", "string[]", "json", "json-document", "secret-ref"]),
    z.strictObject({ map: outputType }),
  ]),
);
const infraValue: z.ZodType<InfraValue> = z.lazy(() =>
  z.union([
    z.custom<InfraValue>(
      (value) => typeof value === "object" && value !== null && REF in value,
    ),
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(infraValue),
    z.record(z.string(), infraValue),
  ]),
) as z.ZodType<InfraValue>;
const manifestSchema = z.strictObject({
  id: z.string().min(1),
  kind: portKind,
  configSchema: z.custom<z.ZodType>((v) => v instanceof z.ZodType),
  capabilities: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean()]),
  ),
  runtimes: z.array(z.string().min(1)).min(1),
  requires: z.array(z.enum(ENVIRONMENT_FEATURES)),
  adapterAuthorization: z.literal("secret-binding").optional(),
  childKinds: z.record(name, portKind).optional(),
  accessFreeCapabilities: z.array(z.string().min(1)).optional(),
});
export const platformSchema = manifestSchema.extend({
  kind: z.literal("platform"),
  runtime: z.string().min(1),
  maxDeploymentNameLength: z.number().int().positive().optional(),
  deploymentNameStartsWithLetter: z.boolean().optional(),
  compute: z.enum(["function", "long-lived"]),
  provides: z.array(z.enum(ENVIRONMENT_FEATURES)),
  authorization: z.enum(["iam", "bindings", "none"]),
  bindingAuthorization: z.literal("presence").optional(),
  presenceBindingKinds: z.array(z.enum(["env", "secret"])).optional(),
  valueSecrets: z.literal("external").optional(),
  bindingKinds: z.array(z.enum(["env", "secret", "platform"])),
  configReferenceKinds: z.array(z.enum(["env", "variable"])).optional(),
  infrastructureConfigReferences: z
    // Dotted paths name a field of a nested setting, e.g. `oidc.issuer`.
    .record(
      z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/),
      z.enum(["string", "number", "bool", "string[]", "json"]),
    )
    .optional(),
  infrastructureOutputReferences: z.array(z.string().min(1)).optional(),
  featureConfig: z
    .partialRecord(z.enum(ENVIRONMENT_FEATURES), z.array(z.string().min(1)))
    .optional(),
  reservedBindings: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*\*?$/)),
  deliversConfigBindings: z.boolean().optional(),
  deploymentIssues: z
    .custom<(deployment: DeploymentConfig) => DeploymentValidationIssue[]>(
      (value) => typeof value === "function",
    )
    .optional(),
});
const descriptorSchema = z.strictObject({
  module: z.strictObject({
    provider: name,
    component: name,
    sensitiveInputs: z.array(refName).optional(),
    outputs: z.record(refName, outputType),
  }),
  inputs: z.custom<
    (config: unknown, deployment: DeploymentView) => Record<string, InfraValue>
  >((v) => typeof v === "function"),
  bindings: z.array(
    z.strictObject({
      name: refName,
      kind: z.enum(["env", "secret", "platform"]),
      purpose: name,
      capabilities: z.array(name).min(1).optional(),
      requireScopedCapabilities: z.array(name).min(1).optional(),
      value: infraValue,
      platformType: z.string().min(1).optional(),
      secretDelivery: z.enum(["identifier", "value"]).optional(),
    }),
  ),
  capabilities: z.record(
    name,
    z.record(name, z.union([z.custom(isOutputRef), z.null()])),
  ),
  resources: z.record(name, infraValue),
});
const selectionSchema: z.ZodType<AdapterSelection> = z.lazy(() =>
  z.strictObject({
    manifest: z.union([platformSchema, manifestSchema]),
    infra: descriptorSchema,
    runtimeModule: z.string().min(1),
    provider: name.optional(),
    config: z.unknown(),
    dependsOn: z.record(name, z.string().min(1)).optional(),
    children: z.record(name, selectionSchema).optional(),
    existing: z.record(refName, infraValue).optional(),
  }),
) as z.ZodType<AdapterSelection>;
const keyedSelections = z
  .record(slotKey, selectionSchema)
  .refine((value) => Object.keys(value).length > 0, "At least one is required");
/** A managed reviewer's name is also its principal's ID (`reviewer:<name>`): at most 32 characters. */
const reviewerSelections = z
  .record(z.string().regex(/^[a-z][a-z0-9]{0,31}$/), selectionSchema)
  .refine(
    (value) => Object.keys(value).length > 0,
    "At least one, or none at all",
  )
  .refine((value) => Object.keys(value).length <= 10, "At most 10 reviewers");
export const rootSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  protection: z.enum(["production", "disposable"]).default("production"),
  outputs: z.record(refName, z.custom(isOutputRef)).optional(),
  providers: z
    .record(
      name,
      z.strictObject({
        source: z.string().min(1),
        version: z.string().min(1),
        region: z.string().min(1).optional(),
        tags: z.record(z.string(), z.string()).optional(),
      }),
    )
    .optional(),
  backend: z
    .strictObject({ type: name, config: z.record(z.string(), infraValue) })
    .optional(),
  variables: z
    .record(
      refName,
      z.strictObject({
        type: z.enum(["string", "number", "bool", "string[]", "json"]),
        sensitive: z.boolean(),
        default: infraValue.optional(),
      }),
    )
    .optional(),
  platform: selectionSchema,
  store: selectionSchema,
  orchestrator: selectionSchema,
  executors: keyedSelections,
  sources: keyedSelections,
  blob: selectionSchema,
  vault: selectionSchema,
  notifier: selectionSchema.optional(),
  reviewers: reviewerSelections.optional(),
  signer: selectionSchema.optional(),
  audit: selectionSchema.optional(),
  // Checked by `authSettingsIssues` (auth-settings.ts), which names each problem's setting path.
  issuers: z.unknown().optional(),
  proxyAuth: z.unknown().optional(),
  backstopMargin: z
    .string()
    .refine((text) => (parseDuration(text) ?? 0) >= 60_000, {
      message:
        "must be a whole number followed by s, m, h or d, at least 1m (for example 10m)",
    })
    .optional(),
  requirements: z
    .record(
      z.string(),
      z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    )
    .optional(),
});
export const platformConfigSchema = z
  .object({
    roles: z.array(role).min(1),
    split: z.array(role),
    http: z.array(role).optional(),
    settings: z
      .partialRecord(
        role,
        z
          .object({
            // Broad portable sanity limits; a platform schema may impose stricter limits.
            memoryMb: z.number().int().min(128).max(1048576).optional(),
            timeoutSec: z.number().int().min(1).max(86400).optional(),
            architecture: z.enum(["x86_64", "arm64"]).optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();
/** Manifest capabilities every adapter of a kind must declare, with their types. */
export const requiredCapabilities: Partial<
  Record<PortKind, Record<string, z.ZodType>>
> = {
  // Lease acquisition and status transitions are compare-and-set; a store that cannot is refused.
  store: { conditionalWrites: z.literal(true) },
  // Validation of a registry stack's `maxTimeout` against its executor (S1) reads `maxTimeoutSec`;
  // the rest is the port's promise about disk, network and cancellation (`executor.ts`).
  executor: executorCapabilitySchemas,
};
