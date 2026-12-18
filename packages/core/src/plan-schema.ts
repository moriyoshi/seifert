import { z } from "zod";
import { configAddress, parseInstanceAddress } from "./terraform-address.js";

/**
 * The parts of `terraform show -json <plan>` that Seifert reads. Unknown fields are tolerated and
 * dropped; keyed maps from the document become `Map`s, so a `__proto__` key stays an ordinary key
 * and never reaches an object prototype. Attribute values (`before`, `after`, the sensitivity and
 * unknown markers, expressions) stay as parsed JSON and are only read through own-property access.
 */

/** Plan JSON format versions Seifert has been checked against. Anything else is refused. */
export const KNOWN_PLAN_FORMAT_VERSIONS: readonly string[] = [
  "1.0",
  "1.1",
  "1.2",
];

export type PlanAction =
  | "no-op"
  | "create"
  | "read"
  | "update"
  | "delete"
  | "forget";

/** Action lists Terraform emits; any other combination is refused. */
const KNOWN_ACTION_LISTS: readonly (readonly PlanAction[])[] = [
  ["no-op"],
  ["create"],
  ["read"],
  ["update"],
  ["delete"],
  ["forget"],
  ["delete", "create"],
  ["create", "delete"],
];

function mapOf<T extends z.ZodType>(value: T) {
  return z.unknown().transform((input, ctx) => {
    const out = new Map<string, z.output<T>>();
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      ctx.addIssue({ code: "custom", message: "expected an object" });
      return z.NEVER;
    }
    for (const key of Object.keys(input)) {
      const parsed = value.safeParse((input as Record<string, unknown>)[key]);
      if (!parsed.success) {
        for (const issue of parsed.error.issues)
          ctx.addIssue({
            code: "custom",
            message: issue.message,
            path: [key, ...issue.path],
          });
        return z.NEVER;
      }
      out.set(key, parsed.data);
    }
    return out;
  });
}

const actionSchema = z.enum([
  "no-op",
  "create",
  "read",
  "update",
  "delete",
  "forget",
]);

const changeSchema = z.object({
  actions: z
    .array(actionSchema)
    .refine(
      (actions) =>
        KNOWN_ACTION_LISTS.some(
          (known) =>
            known.length === actions.length &&
            known.every((action, i) => action === actions[i]),
        ),
      { message: "unknown combination of actions" },
    ),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  after_unknown: z.unknown().optional(),
  before_sensitive: z.unknown().optional(),
  after_sensitive: z.unknown().optional(),
});

const resourceChangeSchema = z
  .object({
    address: z.string(),
    module_address: z.string().optional(),
    mode: z.enum(["managed", "data"]),
    type: z.string(),
    name: z.string(),
    index: z.union([z.string(), z.number()]).optional(),
    deposed: z.string().optional(),
    provider_name: z.string(),
    action_reason: z.string().optional(),
    change: changeSchema,
  })
  .superRefine((value, ctx) => {
    const parsed = parseInstanceAddress(value.address);
    if (
      !parsed ||
      parsed.mode !== value.mode ||
      parsed.type !== value.type ||
      parsed.name !== value.name ||
      parsed.key !== value.index
    )
      ctx.addIssue({
        code: "custom",
        message: `address ${JSON.stringify(value.address)} is malformed or disagrees with mode, type, name or index`,
        path: ["address"],
      });
  });

export type ResourceChange = z.output<typeof resourceChangeSchema>;

const provisionerSchema = z.object({
  type: z.string(),
  expressions: z.unknown().optional(),
});

const resourceConfigSchema = z.object({
  address: z.string(),
  mode: z.enum(["managed", "data"]),
  type: z.string(),
  name: z.string(),
  provider_config_key: z.string().optional(),
  provisioners: z.array(provisionerSchema).optional(),
  expressions: z.unknown().optional(),
  count_expression: z.unknown().optional(),
  for_each_expression: z.unknown().optional(),
  depends_on: z.array(z.string()).optional(),
});

export type ResourceConfig = z.output<typeof resourceConfigSchema>;

const outputConfigSchema = z.object({
  expression: z.unknown().optional(),
  sensitive: z.boolean().optional(),
});

export interface ModuleConfig {
  resources: ResourceConfig[];
  module_calls: Map<string, ModuleCall>;
  outputs: Map<string, z.output<typeof outputConfigSchema>>;
}

export interface ModuleCall {
  source?: string;
  expressions?: unknown;
  count_expression?: unknown;
  for_each_expression?: unknown;
  depends_on?: string[];
  module: ModuleConfig;
}

const moduleCallSchema: z.ZodType<ModuleCall> = z.lazy(() =>
  z.object({
    source: z.string().optional(),
    expressions: z.unknown().optional(),
    count_expression: z.unknown().optional(),
    for_each_expression: z.unknown().optional(),
    depends_on: z.array(z.string()).optional(),
    module: moduleConfigSchema,
  }),
);

const moduleConfigSchema: z.ZodType<ModuleConfig> = z.lazy(() =>
  z.object({
    resources: z.array(resourceConfigSchema).default(() => []),
    module_calls: mapOf(moduleCallSchema).default(() => new Map()),
    outputs: mapOf(outputConfigSchema).default(() => new Map()),
  }),
);

const planSchema = z.object({
  format_version: z
    .string()
    .refine((version) => KNOWN_PLAN_FORMAT_VERSIONS.includes(version), {
      message: `unsupported plan format version; Seifert reads ${KNOWN_PLAN_FORMAT_VERSIONS.join(", ")}`,
    }),
  terraform_version: z.string().optional(),
  errored: z
    .boolean()
    .optional()
    .refine((errored) => errored !== true, {
      message: "the plan errored and cannot be applied",
    }),
  resource_changes: z.array(resourceChangeSchema).default(() => []),
  configuration: z.object({ root_module: moduleConfigSchema }),
  prior_state: z.unknown().optional(),
  relevant_attributes: z
    .array(
      z.object({
        resource: z.string(),
        attribute: z.array(z.union([z.string(), z.number()])),
      }),
    )
    .optional(),
});

export type Plan = z.output<typeof planSchema>;

export interface PlanIssue {
  path: string;
  message: string;
}

export type PlanParseResult =
  | { ok: true; plan: Plan }
  | { ok: false; issues: PlanIssue[] };

function issuePath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const segment of path)
    out +=
      typeof segment === "number"
        ? `[${segment}]`
        : `${out ? "." : ""}${String(segment)}`;
  return out || "(plan)";
}

/** Parse plan JSON (already `JSON.parse`d). Refuses unknown format versions and errored plans. */
export function parsePlan(json: unknown): PlanParseResult {
  const parsed = planSchema.safeParse(json);
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        path: issuePath(issue.path),
        message: issue.message,
      })),
    };
  const seen = new Set<string>();
  for (const [i, change] of parsed.data.resource_changes.entries()) {
    const key = `${change.address}\u0000${change.deposed ?? ""}`;
    if (seen.has(key))
      return {
        ok: false,
        issues: [
          {
            path: `resource_changes[${i}].address`,
            message: `duplicate change for ${change.address}`,
          },
        ],
      };
    seen.add(key);
  }
  return { ok: true, plan: parsed.data };
}

/** The configuration address of a change (`module.a.aws_s3_bucket.b`), without instance keys. */
export function changeConfigAddress(change: ResourceChange): string {
  // The schema has already checked that the address parses.
  const parsed = parseInstanceAddress(change.address);
  if (!parsed) throw new Error(`malformed address ${change.address}`);
  return configAddress(parsed);
}

/** Read an own property of parsed JSON without consulting prototypes. */
export function ownProperty(value: unknown, key: string | number): unknown {
  if (value === null || typeof value !== "object") return undefined;
  return Object.hasOwn(value, key)
    ? (value as Record<string | number, unknown>)[key]
    : undefined;
}
