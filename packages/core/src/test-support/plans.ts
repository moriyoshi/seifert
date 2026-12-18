import { type Plan, parsePlan } from "../plan-schema.js";

/** Test-only builders for plan JSON. */

export interface ChangeSpec {
  address: string;
  actions: string[];
  type?: string;
  before?: unknown;
  after?: unknown;
  after_unknown?: unknown;
  before_sensitive?: unknown;
  after_sensitive?: unknown;
  provider?: string;
  action_reason?: string;
  deposed?: string;
}

/** Split `module.a["k"].type.name[0]` the way plan JSON reports it. */
function describe(address: string) {
  const match =
    /^((?:module\.[A-Za-z_][\w-]*(?:\[[^\]]+\])?\.)*)(data\.)?([A-Za-z_][\w-]*)\.([A-Za-z_][\w-]*)(?:\[(.+)\])?$/.exec(
      address,
    );
  if (!match) throw new Error(`bad test address ${address}`);
  const modulePart = (match[1] ?? "").replace(/\.$/, "");
  const key = match[5];
  return {
    module_address: modulePart || undefined,
    mode: match[2] ? "data" : "managed",
    type: match[3] as string,
    name: match[4] as string,
    index: key === undefined ? undefined : (JSON.parse(key) as string | number),
  };
}

export function changeJson(spec: ChangeSpec): Record<string, unknown> {
  const d = describe(spec.address);
  return {
    address: spec.address,
    ...(d.module_address ? { module_address: d.module_address } : {}),
    mode: d.mode,
    type: spec.type ?? d.type,
    name: d.name,
    ...(d.index === undefined ? {} : { index: d.index }),
    ...(spec.deposed ? { deposed: spec.deposed } : {}),
    provider_name: spec.provider ?? "registry.terraform.io/hashicorp/aws",
    ...(spec.action_reason ? { action_reason: spec.action_reason } : {}),
    change: {
      actions: spec.actions,
      before: spec.before ?? null,
      after: spec.after ?? null,
      after_unknown: spec.after_unknown ?? {},
      before_sensitive: spec.before_sensitive ?? false,
      after_sensitive: spec.after_sensitive ?? false,
    },
  };
}

export function planJson(
  changes: ChangeSpec[],
  rootModule: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    format_version: "1.2",
    terraform_version: "1.15.8",
    resource_changes: changes.map(changeJson),
    configuration: { root_module: rootModule },
  };
}

export function plan(
  changes: ChangeSpec[],
  rootModule: Record<string, unknown> = {},
): Plan {
  const parsed = parsePlan(planJson(changes, rootModule));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.plan;
}

/** A resource configuration entry for `configuration.root_module.resources`. */
export function resource(
  address: string,
  options: {
    references?: string[];
    provisioners?: string[];
    dependsOn?: string[];
  } = {},
): Record<string, unknown> {
  const [type, name] = address.split(".");
  return {
    address,
    mode: "managed",
    type,
    name,
    provider_config_key: "aws",
    ...(options.provisioners
      ? {
          provisioners: options.provisioners.map((t) => ({
            type: t,
            expressions: { command: { constant_value: "x" } },
          })),
        }
      : {}),
    expressions: options.references
      ? { input: { references: options.references } }
      : {},
    ...(options.dependsOn ? { depends_on: options.dependsOn } : {}),
  };
}

export function parsedFixture(json: unknown): Plan {
  const parsed = parsePlan(json);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.plan;
}
