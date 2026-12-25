// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/stack-validation.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// Kept: reference checking, existing outputs, providers, variables, backend, bindings, derived
// grants, physical functions, the deployment view and the dependency graphs. Removed: errtraq's
// topics and queue triggers, cron jobs, record modes, archive, KV groups, alerts, erasure, the
// issuer and release roles, per-role database users and workload identity.

import { authSettingsIssues } from "./auth-settings.js";
import {
  type AdapterSelection,
  ALWAYS_SPLIT_ROLES,
  artifact,
  type Binding,
  configBinding,
  configReferenceBindingName,
  type DeploymentConfig,
  type DeploymentValidationIssue,
  type DeploymentView,
  type DerivedGrant,
  FUNCTION_ROLES,
  type FunctionRole,
  type FunctionSettings,
  HTTP_ROLES,
  type InfraValue,
  isArtifactRef,
  isConfigBindingRef,
  isDeploymentRef,
  isEnvRef,
  isInfraRef,
  isOutputRef,
  isVariableRef,
  KEYED_SLOTS,
  type OutputType,
  output,
  type PhysicalFunction,
  type PlatformConfig,
  type PlatformManifest,
  REF,
  REGISTRY_ARTIFACT,
  runtimeEnvVariableName,
  type ScopedBinding,
  type SecretReadRequirement,
  SLOT_KINDS,
  slotKind,
} from "./deployment-model.js";
import { PORT_REQUIREMENTS } from "./deployment-requirements.js";
import {
  platformConfigSchema,
  platformSchema,
  requiredCapabilities,
  rootSchema,
} from "./deployment-schema.js";

function ownValue<T>(
  record: Record<string, T> | undefined,
  key: string,
): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}
/** Whether a binding proves a role's use of a resource on a presence-authorized platform. */
function provesPresence(platform: PlatformManifest, binding: Binding): boolean {
  return (
    binding.kind === "platform" ||
    binding.kind === "secret" ||
    (platform.presenceBindingKinds?.includes(binding.kind as "env") ?? false)
  );
}

/** Fields a Terraform provider block cannot do without, by provider source. */
const REQUIRED_PROVIDER_FIELDS: Record<string, readonly "region"[]> = {
  "hashicorp/aws": ["region"],
};
const PROVIDER_LABELS: Record<string, string> = { "hashicorp/aws": "AWS" };
function outputTypeAt(
  type: OutputType | undefined,
  path: readonly string[] = [],
): OutputType | undefined {
  for (const _key of path) {
    if (!type || typeof type !== "object") return undefined;
    type = type.map;
  }
  return type;
}
/** Limit nested user data before recursive Zod or infrastructure-value validation. */
export const MAX_DEPLOYMENT_DEPTH = 128;
function excessiveDepth(value: unknown, base: string): string | undefined {
  const work: { value: unknown; depth: number; path: string }[] = [
    { value, depth: 0, path: base },
  ];
  const visited = new WeakMap<object, number>();
  while (work.length) {
    const item = work.pop();
    if (!item?.value || typeof item.value !== "object") continue;
    const prototype = Object.getPrototypeOf(item.value);
    if (
      !Array.isArray(item.value) &&
      prototype !== Object.prototype &&
      prototype !== null
    )
      continue;
    if (item.depth > MAX_DEPLOYMENT_DEPTH) return item.path;
    if ((visited.get(item.value) ?? -1) >= item.depth) continue;
    visited.set(item.value, item.depth);
    for (const key of Object.keys(item.value)) {
      const descriptor = Object.getOwnPropertyDescriptor(item.value, key);
      if (descriptor && "value" in descriptor)
        work.push({
          value: descriptor.value,
          depth: item.depth + 1,
          path: item.path ? `${item.path}.${key}` : key,
        });
    }
  }
  return undefined;
}
/** Terraform's module address derived from a qualified selection path. */
export function moduleName(path: string): string {
  return path.split(".").join("_");
}
interface AccessRequirement {
  selection: string;
  role: FunctionRole;
  capability: string;
  purpose: string;
  requireScoped?: boolean;
}
/** The top-level selection paths of a kind: one for a slot, every key for a keyed slot. */
function pathsOfKind(
  deployment: DeploymentConfig,
  kind: string,
): readonly string[] {
  return [...selections(deployment).keys()].filter(
    (path) => !path.includes(".") && slotKind(path) === kind,
  );
}
function accessRequirements(
  deployment: DeploymentConfig,
  roles: readonly FunctionRole[],
): AccessRequirement[] {
  return PORT_REQUIREMENTS.filter((row) => roles.includes(row.role)).flatMap(
    (row) =>
      pathsOfKind(deployment, row.kind).map((selection) => ({
        selection,
        role: row.role,
        capability: row.capability,
        purpose: row.purpose,
        ...(row.requireScoped ? { requireScoped: true } : {}),
      })),
  );
}
function deriveAccessFor(
  deployment: DeploymentConfig,
  functions: PhysicalFunction[],
): {
  grants: DerivedGrant[];
  bindings: ScopedBinding[];
  secretReads: SecretReadRequirement[];
} {
  const all = selections(deployment);
  const grants: DerivedGrant[] = [];
  const bindings: ScopedBinding[] = [];
  for (const fn of functions) {
    const rows = accessRequirements(deployment, fn.roles);
    for (const row of rows) {
      const sel = all.get(row.selection);
      if (!sel) continue;
      if (
        !grants.some(
          (g) =>
            g.functionId === fn.id &&
            g.selection === row.selection &&
            g.capability === row.capability &&
            g.purpose === row.purpose,
        )
      ) {
        const policyOutput = ownValue(
          ownValue(sel.infra.capabilities, row.capability),
          row.purpose,
        );
        grants.push({
          functionId: fn.id,
          selection: row.selection,
          capability: row.capability,
          purpose: row.purpose,
          ...(policyOutput ? { policyOutput } : {}),
        });
      }
      for (const binding of sel.infra.bindings.filter(
        (b) =>
          b.purpose === row.purpose &&
          (!b.capabilities || b.capabilities.includes(row.capability)),
      ))
        if (
          !bindings.some(
            (b) =>
              b.functionId === fn.id &&
              b.selection === row.selection &&
              b.binding === binding,
          )
        )
          bindings.push({
            functionId: fn.id,
            selection: row.selection,
            binding,
          });
      for (const [childPath, child] of all) {
        if (!childPath.startsWith(`${row.selection}.`)) continue;
        const childPolicies = ownValue(
          child.infra.capabilities,
          row.capability,
        );
        for (const [purpose, policyOutput] of Object.entries(
          childPolicies ?? {},
        )) {
          if (
            !grants.some(
              (g) =>
                g.functionId === fn.id &&
                g.selection === childPath &&
                g.capability === row.capability &&
                g.purpose === purpose,
            )
          )
            grants.push({
              functionId: fn.id,
              selection: childPath,
              capability: row.capability,
              purpose,
              ...(policyOutput ? { policyOutput } : {}),
            });
        }
        for (const binding of child.infra.bindings) {
          if (
            binding.capabilities &&
            !binding.capabilities.includes(row.capability)
          )
            continue;
          if (
            !bindings.some(
              (b) =>
                b.functionId === fn.id &&
                b.selection === childPath &&
                b.binding === binding,
            )
          )
            bindings.push({ functionId: fn.id, selection: childPath, binding });
        }
      }
    }
  }
  return {
    grants,
    bindings,
    secretReads: bindings
      .filter(
        (item) =>
          item.binding.kind === "secret" &&
          item.binding.secretDelivery !== "value",
      )
      .map((item) => ({
        functionId: item.functionId,
        selection: item.selection,
        bindingName: item.binding.name,
        identifier: item.binding.value,
      })),
  };
}
/** Derive the immutable inputs a platform needs, without re-running adapter schemas. */
function qualifyValue(value: InfraValue, owner: string): InfraValue {
  if (Array.isArray(value))
    return value.map((item) => qualifyValue(item, owner));
  if (!value || typeof value !== "object") return value;
  if (isOutputRef(value))
    return value.selection
      ? value
      : output(owner, value.name, ...(value.path ?? []));
  if (isInfraRef(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      qualifyValue(item, owner),
    ]),
  );
}
function deploymentFor(
  deployment: DeploymentConfig,
  functions: PhysicalFunction[],
  config: PlatformConfig,
): DeploymentView {
  const access = deriveAccessFor(deployment, functions);
  const selected = selections(deployment);
  const bindings = access.bindings.map((item) => ({
    ...item,
    binding: {
      ...item.binding,
      value: qualifyValue(item.binding.value, item.selection),
    },
  }));
  const view: DeploymentView = {
    functions: functions.map((fn) => ({
      ...fn,
      artifact: artifact(fn.id),
      http: (config.http ?? []).filter((role) => fn.roles.includes(role)),
      envBindings: bindings.filter(
        (item) => item.functionId === fn.id && item.binding.kind === "env",
      ),
      secretBindings: bindings.filter(
        (item) => item.functionId === fn.id && item.binding.kind === "secret",
      ),
      platformBindings: bindings.filter(
        (item) => item.functionId === fn.id && item.binding.kind === "platform",
      ),
      policies: access.grants
        .filter(
          (grant) =>
            grant.functionId === fn.id && grant.policyOutput !== undefined,
        )
        .map((grant) => ({
          ...grant,
          policyOutput:
            grant.policyOutput &&
            output(
              grant.selection,
              grant.policyOutput.name,
              ...(grant.policyOutput.path ?? []),
            ),
        }))
        // Distinct capabilities may resolve to the same adapter policy output.
        .filter(
          (grant, index, grants) =>
            grants.findIndex(
              (other) =>
                other.selection === grant.selection &&
                other.policyOutput?.name === grant.policyOutput?.name &&
                JSON.stringify(other.policyOutput?.path ?? []) ===
                  JSON.stringify(grant.policyOutput?.path ?? []),
            ) === index,
        ),
      secretReads: access.secretReads
        .filter((item) => item.functionId === fn.id)
        .map((item) => ({
          ...item,
          identifier: qualifyValue(item.identifier, item.selection),
        })),
      requiredFeatures: [
        ...new Set(
          [...access.grants, ...access.bindings]
            .filter((item) => item.functionId === fn.id)
            .flatMap(
              (item) => selected.get(item.selection)?.manifest.requires ?? [],
            ),
        ),
      ].sort(),
      ...(deployment.platform.manifest.bindingAuthorization === "presence"
        ? {
            bindingGrants: access.grants
              .filter(
                (grant) =>
                  grant.functionId === fn.id &&
                  bindings.some(
                    (item) =>
                      item.functionId === fn.id &&
                      item.selection === grant.selection &&
                      provesPresence(
                        deployment.platform.manifest,
                        item.binding,
                      ) &&
                      item.binding.purpose === grant.purpose &&
                      (!item.binding.capabilities ||
                        item.binding.capabilities.includes(grant.capability)),
                  ),
              )
              .map((grant) => ({
                ...grant,
                enforcement: "whole-binding" as const,
              })),
          }
        : {}),
    })),
    name: deployment.name,
    settings: {
      ...(deployment.issuers === undefined
        ? {}
        : { issuers: deployment.issuers }),
      ...(deployment.proxyAuth === undefined
        ? {}
        : { proxyAuth: deployment.proxyAuth }),
      ...(deployment.backstopMargin === undefined
        ? {}
        : { backstopMargin: deployment.backstopMargin }),
    },
    selections: [...selected]
      .filter(([path]) => path !== "platform")
      .map(([path, selection]) => ({
        path,
        id: selection.manifest.id,
        kind: selection.manifest.kind,
        config: selection.config,
      })),
  };
  if (deployment.platform.manifest.deliversConfigBindings) {
    for (const fn of view.functions) {
      const needed = new Set(
        access.grants
          .filter((g) => g.functionId === fn.id)
          .map((g) => g.selection),
      );
      for (const binding of bindings)
        if (binding.functionId === fn.id) needed.add(binding.selection);
      let changed = true;
      while (changed) {
        changed = false;
        for (const path of [...needed]) {
          for (const child of selected.keys())
            if (child.startsWith(`${path}.`) && !needed.has(child)) {
              needed.add(child);
              changed = true;
            }
          for (const target of Object.values(
            selected.get(path)?.dependsOn ?? {},
          ))
            if (!needed.has(target)) {
              needed.add(target);
              changed = true;
            }
        }
      }
      const found = new Set<string>();
      const visited = new WeakSet<object>();
      const visit = (value: unknown, selection: string) => {
        if (
          isVariableRef(value) ||
          (isEnvRef(value) && value.phase === "runtime")
        ) {
          const name = configReferenceBindingName(value);
          const label = `${name}:${isVariableRef(value) ? "variable" : "env"}:${value.name}:${isEnvRef(value) ? JSON.stringify(value.defaultValue) : ""}`;
          if (!found.has(label)) {
            found.add(label);
            fn.envBindings.push({
              functionId: fn.id,
              selection,
              binding: {
                name,
                kind: "env",
                purpose: "config",
                value: configBinding(value),
              },
            });
          }
          return;
        }
        if (value && typeof value === "object") {
          if (visited.has(value)) return;
          visited.add(value);
        }
        if (Array.isArray(value))
          for (const child of value) visit(child, selection);
        else if (value && typeof value === "object" && !isInfraRef(value))
          for (const child of Object.values(value)) visit(child, selection);
      };
      for (const path of needed) visit(selected.get(path)?.config, path);
    }
  }
  return view;
}
export function deriveDeployment(input: DeploymentConfig): DeploymentView {
  const deployment = resolveDeployment(input);
  const config = platformConfigSchema.parse(deployment.platform.config);
  return deploymentFor(
    deployment,
    physicalFunctions(config, deployment.platform.manifest.compute),
    config,
  );
}
/** Access derived from core requirements, grouped by the actual physical functions. */
export function deriveAccess(input: DeploymentConfig): {
  grants: DerivedGrant[];
  bindings: ScopedBinding[];
  secretReads: SecretReadRequirement[];
} {
  const deployment = resolveDeployment(input);
  return deriveAccessFor(
    deployment,
    physicalFunctions(
      platformConfigSchema.parse(deployment.platform.config),
      deployment.platform.manifest.compute,
    ),
  );
}
/** Resolve scopes for only these roles (used by role-specific runtime entrypoints). */
export function bindingsForRoles(
  input: DeploymentConfig,
  roles: readonly FunctionRole[],
): ScopedBinding[] {
  const deployment = resolveDeployment(input);
  return deriveAccessFor(deployment, [
    { id: "runtime", roles: [...roles], settings: {} },
  ]).bindings;
}

// A resolved deployment has already passed all checks, including potentially transforming
// adapter schemas. Keep its construction order alongside its identity.
const resolvedOrders = new WeakMap<DeploymentConfig, string[]>();
const resolvedMarker: unique symbol = Symbol.for(
  "@moriyoshi/seifert-resolved-deployment",
);
export type ResolvedDeployment = DeploymentConfig & {
  readonly [resolvedMarker]: true;
};

// Clone only data objects; schemas are shared, executable objects owned by adapters.
// Never freeze an input object supplied by the caller.
const READ_ONLY_CAPABILITIES = new Set(["read", "list", "fetch", "resolve"]);
const WRITE_CAPABILITY_WORDS = new Set(["write", "delete", "produce"]);
function frozenSnapshot<T>(value: T, seen = new WeakMap<object, object>()): T {
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (
    !Array.isArray(value) &&
    prototype !== Object.prototype &&
    prototype !== null
  )
    return value;
  const previous = seen.get(value);
  if (previous) return previous as T;
  const copy: object = Array.isArray(value) ? [] : Object.create(prototype);
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === "length") continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && "value" in descriptor) {
      Object.defineProperty(copy, key, {
        value: frozenSnapshot(descriptor.value, seen),
        enumerable: descriptor.enumerable,
        writable: false,
        configurable: false,
      });
    }
  }
  return Object.freeze(copy) as T;
}

const sortedEntries = <T>(record: Record<string, T> | undefined) =>
  Object.entries(record ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
/** Flatten all selected modules using stable, qualified selection paths. */
export function selections(
  deployment: DeploymentConfig,
): Map<string, AdapterSelection> {
  const result = new Map<string, AdapterSelection>();
  function add(path: string, selection: AdapterSelection) {
    result.set(path, selection);
    for (const [key, child] of sortedEntries(selection.children))
      add(`${path}.${key}`, child);
  }
  for (const key of Object.keys(SLOT_KINDS) as (keyof typeof SLOT_KINDS)[]) {
    const selection = (
      deployment as unknown as Record<string, AdapterSelection | undefined>
    )[key];
    if (selection) add(key, selection);
  }
  for (const [slot, { prefix }] of Object.entries(KEYED_SLOTS))
    for (const [key, selection] of sortedEntries(
      (
        deployment as unknown as Record<
          string,
          Record<string, AdapterSelection> | undefined
        >
      )[slot],
    ))
      add(`${prefix}${key}`, selection);
  return result;
}
/** Split roles use their role name as id; all remaining roles share id `shared`.
 * Roles and functions follow FUNCTION_ROLES order, independent of input order.
 * Disjoint per-role settings merge; different values for the same setting conflict.
 */
export function physicalFunctions(
  input: unknown,
  /** The platform's `compute`: a single long-lived process hosts every role, so nothing is forced out of it. */
  compute?: PlatformManifest["compute"],
): PhysicalFunction[] {
  const parsed = platformConfigSchema.safeParse(input);
  if (!parsed.success)
    throw new Error("Invalid platform function configuration");
  const config = parsed.data;
  const roles = FUNCTION_ROLES.filter((role) => config.roles.includes(role));
  const isSplit = (role: FunctionRole) =>
    config.split.includes(role) ||
    (compute !== "long-lived" && ALWAYS_SPLIT_ROLES.includes(role));
  const groups = roles
    .filter(isSplit)
    .map((role) => ({ id: role as string, roles: [role] }));
  const shared = roles.filter((role) => !isSplit(role));
  if (shared.length) groups.push({ id: "shared", roles: shared });
  return groups.map(({ id, roles: groupRoles }) => {
    const settings: FunctionSettings = {};
    const owners = new Map<string, string>();
    for (const role of groupRoles) {
      for (const [key, value] of Object.entries(
        config.settings?.[role] ?? {},
      )) {
        const previous = Object.getOwnPropertyDescriptor(settings, key)?.value;
        if (
          previous !== undefined &&
          JSON.stringify(previous) !== JSON.stringify(value)
        )
          throw new Error(
            `Conflicting ${key} settings in function ${id} between roles ${owners.get(key)} and ${role}`,
          );
        Object.defineProperty(settings, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        if (!owners.has(key)) owners.set(key, role);
      }
    }
    return { id, roles: groupRoles, settings };
  });
}
function inspect(input: unknown): {
  issues: DeploymentValidationIssue[];
  resolved?: DeploymentConfig;
  order?: string[];
} {
  if (typeof input === "object" && input !== null && resolvedMarker in input)
    return {
      issues: [
        {
          path: "",
          message:
            "A resolved deployment copy cannot be re-parsed; use the frozen resolved deployment or the original input",
        },
      ],
    };
  const tooDeep = excessiveDepth(input, "");
  if (tooDeep !== undefined)
    return {
      issues: [
        {
          path: tooDeep,
          message: `Deployment exceeds maximum nesting depth ${MAX_DEPLOYMENT_DEPTH}`,
        },
      ],
    };
  if (
    typeof input === "object" &&
    input !== null &&
    "variables" in input &&
    typeof input.variables === "object" &&
    input.variables !== null &&
    Object.hasOwn(input.variables, "__proto__")
  )
    return {
      issues: [
        {
          path: "variables.__proto__",
          message: "Reserved identifier __proto__",
        },
      ],
    };
  const parsed = rootSchema.safeParse(input);
  if (!parsed.success)
    return {
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    };
  const deployment = parsed.data as DeploymentConfig;
  const issues: DeploymentValidationIssue[] = [];
  const fail = (path: string, message: string) =>
    issues.push({ path, message });
  issues.push(...authSettingsIssues(deployment));
  const platformParsed = platformSchema.safeParse(deployment.platform.manifest);
  if (!platformParsed.success) {
    fail("platform.manifest", "Invalid platform manifest");
    return { issues };
  }
  const platform = platformParsed.data;
  if (
    platform.deploymentNameStartsWithLetter &&
    !/^[a-z]/.test(deployment.name)
  )
    fail(
      "name",
      `Deployment name must start with a lowercase letter for platform ${platform.id}`,
    );
  if (
    platform.maxDeploymentNameLength !== undefined &&
    deployment.name.length > platform.maxDeploymentNameLength
  )
    fail(
      "name",
      `Deployment name exceeds ${platform.maxDeploymentNameLength} characters allowed by platform ${platform.id}`,
    );
  for (const [key, provider] of Object.entries(deployment.providers ?? {}))
    for (const [source, fields] of Object.entries(REQUIRED_PROVIDER_FIELDS))
      if (new RegExp(`(?:^|/)${source}$`).test(provider.source))
        for (const field of fields)
          if (!provider[field])
            fail(
              `providers.${key}.${field}`,
              `${field[0]?.toUpperCase()}${field.slice(1)} is required for the ${PROVIDER_LABELS[source] ?? source} provider`,
            );
  for (const [provider, entry] of Object.entries(deployment.providers ?? {}))
    for (const key of Object.keys(entry.tags ?? {}))
      if (!/^[A-Za-z0-9_./:@+ -]+$/.test(key))
        fail(
          `providers.${provider}.tags.${key}`,
          "Unsafe infrastructure object key",
        );
  const all = selections(deployment);
  const hasValueSecrets = [...all.values()].some((selection) =>
    selection.infra.bindings.some(
      (binding) => binding.secretDelivery === "value",
    ),
  );
  const moduleNames = new Map<string, string>();
  for (const path of all.keys()) {
    const name = moduleName(path);
    const previous = moduleNames.get(name);
    if (previous) fail(path, `Module name ${name} collides with ${previous}`);
    else moduleNames.set(name, path);
  }
  const rawConfigs = new Map<string, unknown>();
  const graph = new Map<string, Set<string>>();
  const moduleGraph = new Map<string, Set<string>>();
  for (const path of all.keys()) {
    graph.set(path, new Set());
    moduleGraph.set(path, new Set());
  }
  for (const [path, sel] of all) {
    rawConfigs.set(path, sel.config);
    if (!path.includes(".") && sel.manifest.kind !== slotKind(path))
      fail(path, `Expected ${slotKind(path) ?? path} adapter`);
    for (const [key, child] of Object.entries(sel.children ?? {})) {
      const expected = ownValue(sel.manifest.childKinds, key);
      if (!expected)
        fail(
          `${path}.children.${key}`,
          "Child kind is not declared by the parent manifest",
        );
      else if (expected !== child.manifest.kind)
        fail(
          `${path}.children.${key}`,
          `Expected ${expected} child adapter, got ${child.manifest.kind}`,
        );
      if (child.manifest.kind === "platform")
        fail(`${path}.children.${key}`, "Platform adapters cannot be nested");
    }
    if (!sel.manifest.runtimes.includes(platform.runtime))
      fail(
        path,
        `Adapter ${sel.manifest.id} does not support runtime ${platform.runtime}`,
      );
    for (const [cap, schema] of Object.entries(
      requiredCapabilities[sel.manifest.kind] ?? {},
    ))
      if (!schema.safeParse(ownValue(sel.manifest.capabilities, cap)).success)
        fail(
          `${path}.manifest.capabilities.${cap}`,
          "Missing or invalid capability",
        );
    try {
      const config = sel.manifest.configSchema.safeParse(sel.config);
      if (!config.success)
        for (const i of config.error.issues)
          fail([path, "config", ...i.path].join("."), i.message);
      else {
        const tooDeep = excessiveDepth(config.data, `${path}.config`);
        if (tooDeep !== undefined)
          fail(
            tooDeep,
            `Deployment exceeds maximum nesting depth ${MAX_DEPLOYMENT_DEPTH}`,
          );
        else sel.config = config.data;
      }
    } catch (error) {
      fail(
        `${path}.config`,
        hasValueSecrets
          ? "Config validation failed"
          : `Config validation failed: ${String(error)}`,
      );
    }
    if (
      sel.infra.module.provider !== "local" &&
      !ownValue(deployment.providers, sel.provider ?? sel.infra.module.provider)
    )
      fail(`${path}.provider`, "Missing provider requirement");
    const selectedProvider = ownValue(
      deployment.providers,
      sel.provider ?? sel.infra.module.provider,
    );
    if (
      sel.infra.module.provider !== "local" &&
      selectedProvider &&
      !selectedProvider.source.endsWith(`/${sel.infra.module.provider}`)
    )
      fail(
        `${path}.provider`,
        "Provider source does not match the module provider family",
      );
    if (path.includes(".")) {
      const parentKind = slotKind(path.split(".")[0] ?? "");
      const parentCapabilities = new Set(
        PORT_REQUIREMENTS.filter((row) => row.kind === parentKind).map(
          (row) => row.capability,
        ),
      );
      for (const capability of Object.keys(sel.infra.capabilities))
        if (!parentCapabilities.has(capability))
          fail(
            `${path}.infra.capabilities.${capability}`,
            "Child capability has no parent-port requirement and cannot be delivered",
          );
      for (const [index, binding] of sel.infra.bindings.entries())
        for (const capability of binding.capabilities ?? [])
          if (!parentCapabilities.has(capability))
            fail(
              `${path}.infra.bindings.${index}`,
              `Child binding capability ${capability} cannot be delivered`,
            );
      for (const purpose of Object.keys(sel.infra.resources))
        if (
          !sel.infra.bindings.some((binding) => binding.purpose === purpose) &&
          !Object.values(sel.infra.capabilities).some((policies) =>
            Object.hasOwn(policies, purpose),
          )
        )
          fail(
            `${path}.infra.resources.${purpose}`,
            "Child resource has no binding or capability and cannot be delivered",
          );
    }
    for (const [alias, target] of Object.entries(sel.dependsOn ?? {})) {
      if (!all.has(target))
        fail(`${path}.dependsOn.${alias}`, "Unknown selection");
      else graph.get(path)?.add(target);
    }
  }
  const cfg = platformConfigSchema.safeParse(deployment.platform.config);
  if (!cfg.success) {
    fail("platform.config", "Invalid platform function configuration");
    return { issues };
  }
  const functions = cfg.data as PlatformConfig;
  if (
    new Set(functions.roles).size !== functions.roles.length ||
    new Set(functions.split).size !== functions.split.length
  )
    fail("platform.config.roles", "Duplicate function role");
  for (const roleName of functions.split)
    if (!functions.roles.includes(roleName))
      fail("platform.config.split", `Unknown deployed role ${roleName}`);
  if (new Set(functions.http ?? []).size !== (functions.http ?? []).length)
    fail("platform.config.http", "Duplicate HTTP role");
  for (const roleName of functions.http ?? []) {
    if (!HTTP_ROLES.includes(roleName))
      fail("platform.config.http", `Role ${roleName} has no HTTP app`);
    if (!functions.roles.includes(roleName))
      fail("platform.config.http", `Platform does not deploy ${roleName}`);
  }
  for (const roleName of Object.keys(functions.settings ?? {}))
    if (!functions.roles.includes(roleName as FunctionRole))
      fail("platform.config.settings", `Unknown deployed role ${roleName}`);
  // The entry points refuse to start without their credentials' sources, so refuse it here.
  if (functions.roles.includes("api") && !deployment.issuers?.length)
    fail(
      "issuers",
      "The api role verifies Bearer tokens and needs at least one issuer",
    );
  if (
    functions.roles.includes("dashboard") &&
    deployment.proxyAuth === undefined
  )
    fail(
      "proxyAuth",
      "The dashboard role authenticates by proxy assertion and needs proxyAuth",
    );
  const walkedValues = new WeakMap<object, Set<string>>();
  const missingExisting = new Set<string>();
  const failMissingExisting = (
    target: string,
    name: string,
    label: string,
    needer: string,
  ) => {
    if (missingExisting.has(label)) return;
    missingExisting.add(label);
    fail(
      `${target}.existing.${name}`,
      `Missing existing output ${label} (first needed by ${needer})`,
    );
  };
  let groups: PhysicalFunction[] = [];
  const checkValue = (
    value: unknown,
    owner: string,
    path: string,
    allowRuntime: boolean,
    seen = new Set<object>(),
    configMode = false,
    reachable = true,
    seenOutputs = new Set<string>(),
    context: "input" | "existing" | "backend" | "other" = "other",
    sensitiveInput = false,
  ) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean"
    )
      return;
    if (typeof value === "number" && Number.isFinite(value)) return;
    if (typeof value !== "object" || seen.has(value)) {
      fail(path, "Invalid infrastructure value");
      return;
    }
    const walked = `${owner}|${allowRuntime}|${configMode}|${reachable}|${context}|${sensitiveInput}`;
    const walkedBefore = walkedValues.get(value);
    if (walkedBefore?.has(walked)) return;
    seen.add(value);
    const leave = () => {
      seen.delete(value);
      if (walkedBefore) walkedBefore.add(walked);
      else walkedValues.set(value, new Set([walked]));
    };
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        checkValue(
          item,
          owner,
          `${path}.${i}`,
          allowRuntime,
          seen,
          configMode,
          reachable,
          seenOutputs,
          context,
          sensitiveInput,
        );
      });
      leave();
      return;
    }
    if (
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    ) {
      fail(path, "Expected a plain serializable object");
      leave();
      return;
    }
    if (REF in value) {
      const keys = Object.keys(value).sort();
      // The declared type of a platform infrastructure-only field (`infrastructureConfigReferences`).
      const declaredInfraType =
        owner === "platform" && path.startsWith("platform.config.")
          ? (ownValue(
              platform.infrastructureConfigReferences,
              path.slice("platform.config.".length),
            ) ??
            // `issuers.2.audience` is declared once as `issuers.audience`.
            ownValue(
              platform.infrastructureConfigReferences,
              path.slice("platform.config.".length).replace(/\.\d+(?=\.)/g, ""),
            ))
          : undefined;
      // A module output may fill such a field when its declared type is the field's type. It is
      // rendered into the platform module's input only; a runtime never resolves it.
      const infraOutput =
        isOutputRef(value) &&
        declaredInfraType !== undefined &&
        platform.infrastructureOutputReferences?.includes(
          path.slice("platform.config.".length),
        ) === true &&
        (() => {
          const actual = outputTypeAt(
            ownValue(
              all.get(value.selection ?? owner)?.infra.module.outputs,
              value.name,
            ),
            value.path,
          );
          // An unknown selection or output is reported by the output checks below.
          if (actual === undefined || actual === declaredInfraType) return true;
          fail(
            path,
            `Infrastructure config output must have type ${declaredInfraType}`,
          );
          return true;
        })();
      if (
        configMode &&
        !infraOutput &&
        !(
          isVariableRef(value) ||
          (isEnvRef(value) && value.phase === "runtime")
        )
      )
        fail(
          path,
          "Only runtime environment and variable references are allowed in config",
        );
      if (
        configMode &&
        (isVariableRef(value) || (isEnvRef(value) && value.phase === "runtime"))
      ) {
        const kind = isVariableRef(value) ? "variable" : "env";
        const infraType = isVariableRef(value) ? declaredInfraType : undefined;
        if (infraType && path.startsWith("platform.config.")) {
          const actualType = ownValue(deployment.variables, value.name)?.type;
          if (actualType && actualType !== infraType)
            fail(
              path,
              `Infrastructure config variable must have type ${infraType}`,
            );
        } else if (!platform.configReferenceKinds?.includes(kind))
          fail(path, `Platform does not support ${kind} config references`);
      }
      if (
        isConfigBindingRef(value) &&
        keys.length === 1 &&
        keys[0] === "source" &&
        context === "input" &&
        owner === "platform" &&
        (isVariableRef(value.source) ||
          (isEnvRef(value.source) && value.source.phase === "runtime"))
      ) {
        checkValue(
          value.source,
          owner,
          `${path}.source`,
          true,
          seen,
          false,
          reachable,
          seenOutputs,
          context,
          sensitiveInput,
        );
      } else if (
        isOutputRef(value) &&
        keys.every((k) => ["name", "selection", "path"].includes(k)) &&
        typeof value.name === "string" &&
        value.name &&
        (value.selection === undefined ||
          typeof value.selection === "string") &&
        (value.path === undefined ||
          (Array.isArray(value.path) &&
            value.path.length > 0 &&
            value.path.every(
              (key) =>
                typeof key === "string" &&
                /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key),
            )))
      ) {
        const target = value.selection ?? owner;
        const selected = all.get(target);
        if (!selected) fail(path, `Unknown selection ${target}`);
        else if (!Object.hasOwn(selected.infra.module.outputs, value.name))
          fail(path, `Unknown output ${target}.${value.name}`);
        else if (
          !outputTypeAt(
            ownValue(selected.infra.module.outputs, value.name),
            value.path,
          )
        )
          fail(path, `Invalid key path in output ${target}.${value.name}`);
        else if (reachable && selected.existing) {
          const label = [target, value.name, ...(value.path ?? [])].join(".");
          if (seenOutputs.has(label)) {
            fail(path, `Existing output cycle at ${label}`);
            leave();
            return;
          }
          seenOutputs.add(label);
          let replacement: unknown = ownValue(selected.existing, value.name);
          if (replacement === undefined)
            failMissingExisting(target, value.name, label, path);
          else if (isOutputRef(replacement))
            checkValue(
              output(
                replacement.selection ?? target,
                replacement.name,
                ...(replacement.path ?? []),
                ...(value.path ?? []),
              ),
              target,
              `${path} -> ${label}`,
              false,
              seen,
              false,
              true,
              seenOutputs,
              "existing",
              false,
            );
          else {
            for (const key of value.path ?? []) {
              if (
                !replacement ||
                typeof replacement !== "object" ||
                Array.isArray(replacement) ||
                REF in replacement ||
                !Object.hasOwn(replacement, key)
              ) {
                failMissingExisting(target, value.name, label, path);
                replacement = undefined;
                break;
              }
              replacement = Object.getOwnPropertyDescriptor(
                replacement,
                key,
              )?.value;
            }
            if (replacement !== undefined)
              checkValue(
                replacement,
                target,
                `${path} -> ${label}`,
                false,
                seen,
                false,
                true,
                seenOutputs,
                "existing",
                false,
              );
          }
          seenOutputs.delete(label);
        }
        if (
          target !== owner &&
          selected &&
          (context === "input" || context === "existing")
        )
          moduleGraph.get(owner)?.add(target);
        if (target === owner && context === "existing")
          fail(path, "Existing value cannot refer to its own output");
        if (target === owner && context === "input")
          fail(path, "Module input cannot reference its own output");
      } else if (
        isArtifactRef(value) &&
        keys.length === 1 &&
        keys[0] === "functionId" &&
        typeof value.functionId === "string"
      ) {
        if (context !== "input" || owner !== "platform")
          fail(
            path,
            "Artifact references are only valid in platform module inputs",
          );
        else if (
          value.functionId !== REGISTRY_ARTIFACT &&
          !groups.some((fn) => fn.id === value.functionId)
        )
          fail(path, `Unknown artifact function ${value.functionId}`);
      } else if (
        isDeploymentRef(value) &&
        keys.every((k) => ["name", "provider"].includes(k)) &&
        ["name", "region", "tags", "protection"].includes(value.name)
      ) {
        if (
          (value.name === "name" || value.name === "protection") &&
          value.provider !== undefined
        )
          fail(path, "Deployment name is not provider-qualified");
        if (value.name !== "name" && value.name !== "protection") {
          const provider =
            value.provider ??
            all.get(owner)?.provider ??
            all.get(owner)?.infra.module.provider;
          const entry = provider
            ? ownValue(deployment.providers, provider)
            : undefined;
          if (!entry) fail(path, `Unknown provider ${provider ?? ""}`);
          else if (value.name === "region" && !entry.region)
            fail(path, `Provider ${provider} region is missing`);
        }
      } else if (
        isVariableRef(value) &&
        keys.length === 1 &&
        keys[0] === "name" &&
        typeof value.name === "string"
      ) {
        const declaration = ownValue(deployment.variables, value.name);
        if (!declaration) fail(path, `Unknown variable ${value.name}`);
        else if (
          declaration.sensitive &&
          !(context === "input" && sensitiveInput)
        )
          fail(
            path,
            "Sensitive variables require a declared sensitive module input",
          );
        else if (
          !declaration.sensitive &&
          context === "input" &&
          sensitiveInput
        )
          // A secret in a non-sensitive variable is printed in plans and may carry a default that
          // lands in the tfvars file.
          fail(
            path,
            `A sensitive module input requires a variable declared with sensitive: true (${value.name} is not)`,
          );
      } else if (
        isEnvRef(value) &&
        keys.every((k) =>
          ["name", "phase", "defaultValue", "suffix", "valueType"].includes(k),
        ) &&
        typeof value.name === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(value.name) &&
        ["runtime", "generate"].includes(value.phase) &&
        (value.defaultValue === undefined ||
          typeof value.defaultValue === "string") &&
        (value.suffix === undefined || typeof value.suffix === "string") &&
        (value.valueType === undefined || value.valueType === "number") &&
        (value.phase === "runtime" ||
          (value.defaultValue === undefined &&
            value.suffix === undefined &&
            value.valueType === undefined))
      ) {
        if (value.phase === "generate" && context !== "backend")
          fail(
            path,
            "Generation environment references are only allowed in backend config",
          );
        if (value.phase === "runtime" && !allowRuntime)
          fail(
            path,
            "Runtime environment reference cannot resolve during generation",
          );
      } else fail(path, "Invalid reference");
    } else {
      for (const [k, v] of Object.entries(value)) {
        if (!configMode && !/^[A-Za-z0-9_./:@+ -]+$/.test(k))
          fail(`${path}.${k}`, "Unsafe infrastructure object key");
        checkValue(
          v,
          owner,
          `${path}.${k}`,
          allowRuntime,
          seen,
          configMode,
          reachable,
          seenOutputs,
          context,
          sensitiveInput,
        );
      }
    }
    leave();
  };
  for (const [name, declaration] of Object.entries(
    deployment.variables ?? {},
  )) {
    if (declaration.default === undefined) continue;
    const value = declaration.default;
    if (declaration.sensitive)
      fail(
        `variables.${name}.default`,
        "Sensitive variables cannot have deployment defaults",
      );
    const valid =
      declaration.type === "string"
        ? typeof value === "string"
        : declaration.type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : declaration.type === "bool"
            ? typeof value === "boolean"
            : declaration.type === "string[]"
              ? Array.isArray(value) &&
                value.every((item) => typeof item === "string")
              : !!value && typeof value === "object" && !isInfraRef(value);
    if (!valid)
      fail(
        `variables.${name}.default`,
        `Invalid ${declaration.type} variable default`,
      );
    const checkLiteral = (item: InfraValue): void => {
      if (isInfraRef(item)) {
        fail(
          `variables.${name}.default`,
          "Variable defaults must be literal values",
        );
        return;
      }
      if (item && typeof item === "object")
        for (const child of Object.values(item)) checkLiteral(child);
    };
    checkLiteral(value);
  }
  if (deployment.backend) {
    checkValue(
      deployment.backend.config,
      "platform",
      "backend.config",
      false,
      new Set(),
      false,
      true,
      new Set(),
      "backend",
    );
    const safeBackendKeys: Record<string, readonly string[]> = {
      s3: [
        "bucket",
        "key",
        "region",
        "workspace_key_prefix",
        "use_lockfile",
        "encrypt",
        "kms_key_id",
      ],
      local: ["path", "workspace_dir"],
    };
    const allowedBackendKeys = ownValue(
      safeBackendKeys,
      deployment.backend.type,
    );
    if (!allowedBackendKeys)
      fail(
        "backend.type",
        "Unsupported backend; credentials must come from the backend environment",
      );
    for (const key of Object.keys(deployment.backend.config))
      if (!allowedBackendKeys?.includes(key))
        fail(
          `backend.config.${key}`,
          "Backend setting is not permitted; credentials must come from the backend environment",
        );
    const checkBackend = (value: InfraValue, path: string): void => {
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          checkBackend(item, `${path}.${index}`);
        });
        return;
      }
      if (!value || typeof value !== "object") return;
      if (isInfraRef(value)) {
        if (
          isEnvRef(value) &&
          /SECRET|TOKEN|PASSWORD|PRIVATE|CREDENTIAL|ACCESS_KEY|API_KEY/i.test(
            value.name,
          )
        )
          fail(path, "Backend credential environment references are forbidden");
        if (!isEnvRef(value) || value.phase !== "generate")
          fail(
            path,
            "Backend config requires literals or generation environment references",
          );
        return;
      }
      for (const [key, item] of Object.entries(value))
        checkBackend(item, `${path}.${key}`);
    };
    for (const [key, value] of Object.entries(deployment.backend.config)) {
      if (value !== null && typeof value === "object" && !isInfraRef(value))
        fail(
          `backend.config.${key}`,
          "Backend metadata settings must be scalar values",
        );
      checkBackend(value, `backend.config.${key}`);
    }
  }
  function existingTypeCompatible(
    value: InfraValue,
    expected: OutputType,
    owner: string,
  ): boolean {
    if (isOutputRef(value)) {
      const actual = outputTypeAt(
        ownValue(
          all.get(value.selection ?? owner)?.infra.module.outputs,
          value.name,
        ),
        value.path,
      );
      return !actual || JSON.stringify(actual) === JSON.stringify(expected);
    }
    if (typeof expected === "object") {
      if (isVariableRef(value))
        return ownValue(deployment.variables, value.name)?.type === "json";
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        isInfraRef(value)
      )
        return false;
      return Object.values(value).every((item) =>
        existingTypeCompatible(item, expected.map, owner),
      );
    }
    if (isDeploymentRef(value))
      return value.name === "tags"
        ? expected === "json"
        : expected === "string";
    if (isEnvRef(value))
      return expected === "string" || expected === "secret-ref";
    if (isVariableRef(value)) {
      const type = ownValue(deployment.variables, value.name)?.type;
      return (
        !type ||
        (expected === "string" && type === "string") ||
        (expected === "string[]" && type === "string[]") ||
        (expected === "secret-ref" && type === "string") ||
        (expected === "json-document" && type === "string") ||
        (expected === "json" && type === "json")
      );
    }
    if (expected === "string" || expected === "secret-ref")
      return typeof value === "string";
    if (expected === "json-document") {
      if (typeof value !== "string") return false;
      try {
        JSON.parse(value);
        return true;
      } catch {
        return false;
      }
    }
    if (expected === "string[]")
      return (
        Array.isArray(value) && value.every((item) => typeof item === "string")
      );
    // JSON outputs use native object/array values, not encoded JSON strings.
    return !!value && typeof value === "object";
  }
  try {
    groups = physicalFunctions(functions, platform.compute);
  } catch (error) {
    fail(
      "platform.config.settings",
      error instanceof Error ? error.message : String(error),
    );
  }
  // Descriptors cannot alter the data that validation subsequently relies on.
  const view = frozenSnapshot(deploymentFor(deployment, groups, functions));
  const runtimeDefaults = new Map<string, string | undefined>();
  for (const fn of view.functions) {
    const bindingNames = new Set<string>();
    for (const item of [
      ...fn.envBindings,
      ...fn.secretBindings,
      ...fn.platformBindings,
    ]) {
      if (
        isConfigBindingRef(item.binding.value) &&
        isEnvRef(item.binding.value.source)
      ) {
        const ref = item.binding.value.source;
        const generated = runtimeEnvVariableName(ref.name);
        if (Object.hasOwn(deployment.variables ?? {}, generated))
          fail(
            `platform.functions.${fn.id}`,
            `Runtime environment ${ref.name} conflicts with deployment variable ${generated}`,
          );
        if (
          runtimeDefaults.has(ref.name) &&
          runtimeDefaults.get(ref.name) !== ref.defaultValue
        )
          fail(
            `platform.functions.${fn.id}`,
            `Conflicting defaults for runtime environment ${ref.name}`,
          );
        runtimeDefaults.set(ref.name, ref.defaultValue);
      }
      if (bindingNames.has(item.binding.name))
        fail(
          `platform.functions.${fn.id}`,
          `Duplicate binding ${item.binding.name} in function`,
        );
      bindingNames.add(item.binding.name);
      if (
        item.selection !== "platform" &&
        platform.reservedBindings.some((pattern) =>
          pattern.endsWith("*")
            ? item.binding.name.startsWith(pattern.slice(0, -1))
            : item.binding.name === pattern,
        )
      )
        fail(
          `platform.functions.${fn.id}`,
          `Reserved binding name ${item.binding.name}`,
        );
    }
  }
  for (const [name, ref] of Object.entries(deployment.outputs ?? {})) {
    checkValue(ref, "platform", `outputs.${name}`, false);
    const urlRole = /^(api|dashboard)_url$/.exec(name)?.[1];
    if (urlRole && !(functions.http ?? []).includes(urlRole as FunctionRole))
      fail(
        `outputs.${name}`,
        `Output ${name} requires the ${urlRole} role in platform.config.http`,
      );
  }
  if (
    platform.authorization === "none" &&
    (platform.compute !== "long-lived" || groups.length !== 1)
  )
    fail(
      "platform.manifest.authorization",
      "No authorization requires a single long-lived process",
    );
  if (
    platform.bindingAuthorization === "presence" &&
    platform.authorization !== "bindings"
  )
    fail(
      "platform.manifest.bindingAuthorization",
      "Binding presence requires binding authorization",
    );
  if (
    platform.presenceBindingKinds &&
    platform.bindingAuthorization !== "presence"
  )
    fail(
      "platform.manifest.presenceBindingKinds",
      "Presence binding kinds require binding presence",
    );
  for (const [path, sel] of all) {
    for (const feature of sel.manifest.requires) {
      if (
        !platform.provides.includes(feature) ||
        (feature === "long-lived-process" &&
          platform.compute !== "long-lived") ||
        (feature === "shared-process-state" &&
          (platform.compute !== "long-lived" || groups.length !== 1))
      )
        fail(
          `${path}.manifest.requires`,
          `Platform does not provide ${feature}`,
        );
      // The feature needs the platform's own settings (for `vpc`, the network's subnets and
      // security groups); a literal list, a variable or a module output all count.
      else
        for (const field of platform.featureConfig?.[feature] ?? []) {
          const value = ownValue(
            deployment.platform.config as Record<string, unknown>,
            field,
          );
          if (value === undefined || (Array.isArray(value) && !value.length))
            fail(
              `platform.config.${field}`,
              `${path} requires ${feature}, so ${field} must be set on the platform`,
            );
        }
    }
  }
  const names = new Map<string, string>();
  for (const [path, sel] of all) {
    // Inspect before parsing as well: a coercion or transform must not hide a
    // reference that is illegal in config.
    checkValue(
      rawConfigs.get(path),
      path,
      `${path}.config`,
      true,
      new Set(),
      true,
    );
    checkValue(sel.config, path, `${path}.config`, true, new Set(), true);
    try {
      const inputs = sel.existing
        ? {}
        : sel.infra.inputs(sel.config, view, { path });
      if (!inputs || typeof inputs !== "object" || Array.isArray(inputs))
        fail(`${path}.infra.inputs`, "Expected an input record");
      else if (excessiveDepth(inputs, `${path}.infra.inputs`) !== undefined)
        fail(
          `${path}.infra.inputs`,
          `Deployment exceeds maximum nesting depth ${MAX_DEPLOYMENT_DEPTH}`,
        );
      else
        for (const [key, value] of Object.entries(inputs))
          checkValue(
            value,
            path,
            `${path}.infra.inputs.${key}`,
            false,
            new Set(),
            false,
            true,
            new Set(),
            "input",
            sel.infra.module.sensitiveInputs?.includes(key) ?? false,
          );
    } catch (error) {
      fail(
        `${path}.infra.inputs`,
        hasValueSecrets ? "Descriptor input failed" : String(error),
      );
    }
    if (sel.existing) {
      for (const [name, val] of Object.entries(sel.existing)) {
        if (!Object.hasOwn(sel.infra.module.outputs, name))
          fail(`${path}.existing.${name}`, "Unknown existing output");
        checkValue(
          val,
          path,
          `${path}.existing.${name}`,
          false,
          new Set(),
          false,
          false,
          new Set(),
          "existing",
        );
        const expected = ownValue(sel.infra.module.outputs, name);
        if (expected && !existingTypeCompatible(val, expected, path))
          fail(
            `${path}.existing.${name}`,
            `Expected ${typeof expected === "string" ? expected : JSON.stringify(expected)} output value`,
          );
      }
    }
    for (const [i, binding] of sel.infra.bindings.entries()) {
      const loc = `${path}.infra.bindings.${i}`;
      if (binding.secretDelivery && binding.kind !== "secret")
        fail(loc, "Secret delivery is valid only on a secret binding");
      for (const capability of binding.requireScopedCapabilities ?? [])
        if (
          !Object.hasOwn(sel.infra.capabilities, capability) ||
          (binding.capabilities && !binding.capabilities.includes(capability))
        )
          fail(
            loc,
            `Scoped capability ${capability} is not delivered by this binding`,
          );
      if (!platform.bindingKinds.includes(binding.kind))
        fail(loc, `Platform does not support ${binding.kind} bindings`);
      if (
        platform.reservedBindings.some((pattern) =>
          pattern.endsWith("*")
            ? binding.name.startsWith(pattern.slice(0, -1))
            : binding.name === pattern,
        )
      )
        fail(loc, `Reserved binding name ${binding.name}`);
      if (binding.kind === "platform" && !binding.platformType)
        fail(loc, "Platform binding requires a type");
      if (binding.kind !== "platform" && binding.platformType)
        fail(loc, "Unexpected platform binding type");
      checkValue(
        binding.value,
        path,
        `${loc}.value`,
        true,
        new Set(),
        false,
        false,
      );
      if (binding.kind === "env") {
        const value = binding.value;
        const scalar =
          typeof value === "string" ||
          (isEnvRef(value) && value.valueType === undefined) ||
          (isVariableRef(value) &&
            ownValue(deployment.variables, value.name)?.type === "string") ||
          (isDeploymentRef(value) && value.name !== "tags") ||
          (isOutputRef(value) &&
            outputTypeAt(
              ownValue(
                all.get(value.selection ?? path)?.infra.module.outputs,
                value.name,
              ),
              value.path,
            ) === "string");
        if (!scalar) fail(loc, "Environment binding requires a scalar string");
      }
      if (binding.kind === "secret") {
        const value = binding.value;
        if (binding.secretDelivery === "value") {
          if (platform.valueSecrets !== "external")
            fail(
              loc,
              "Platform cannot keep secret values out of generated files",
            );
          if (
            !isEnvRef(value) ||
            value.phase !== "runtime" ||
            value.defaultValue !== undefined ||
            value.suffix !== undefined ||
            value.valueType !== undefined
          )
            fail(
              loc,
              "Value secret requires a runtime environment reference without a default",
            );
        } else if (!isOutputRef(value) && !isVariableRef(value))
          fail(loc, "Secret binding must reference a secret-store identifier");
        else if (isOutputRef(value)) {
          const target = value.selection ?? path;
          const outputType = outputTypeAt(
            ownValue(all.get(target)?.infra.module.outputs, value.name),
            value.path,
          );
          if (outputType && outputType !== "secret-ref")
            fail(loc, "Secret output must be declared as secret-ref");
        } else if (
          isVariableRef(value) &&
          (ownValue(deployment.variables, value.name)?.type !== "string" ||
            ownValue(deployment.variables, value.name)?.sensitive)
        )
          fail(
            loc,
            "Secret identifier variable must be a non-sensitive string",
          );
      }
      if (!Object.hasOwn(sel.infra.resources, binding.purpose))
        fail(loc, `Unknown binding purpose ${binding.purpose}`);
      for (const capability of binding.capabilities ?? [])
        if (!Object.hasOwn(sel.infra.capabilities, capability))
          fail(loc, `Unknown binding capability ${capability}`);
    }
    for (const [purpose, resource] of Object.entries(sel.infra.resources))
      checkValue(
        resource,
        path,
        `${path}.infra.resources.${purpose}`,
        false,
        new Set(),
        false,
        false,
      );
    for (const [capability, policies] of Object.entries(
      sel.infra.capabilities,
    )) {
      for (const [purpose, policy] of Object.entries(policies)) {
        const loc = `${path}.infra.capabilities.${capability}.${purpose}`;
        if (!Object.hasOwn(sel.infra.resources, purpose))
          fail(loc, "Unknown policy resource purpose");
        if (policy) {
          checkValue(policy, path, loc, false, new Set(), false, false);
          const policyType = outputTypeAt(
            ownValue(sel.infra.module.outputs, policy.name),
            policy.path,
          );
          if (
            (policy.selection ?? path) !== path ||
            policyType !== "json-document"
          )
            fail(
              loc,
              "Capability requires a declared JSON policy document output from its own module",
            );
          if (READ_ONLY_CAPABILITIES.has(capability)) {
            const names = [policy.name, ...(policy.path ?? [])]
              .flatMap((part) => part.split(/[^A-Za-z0-9]+/))
              .filter((part) => WRITE_CAPABILITY_WORDS.has(part));
            if (names.length)
              fail(
                loc,
                `Read capability ${capability} must not use the ${names[0]} policy output`,
              );
          }
        }
      }
    }
  }
  for (const row of accessRequirements(deployment, functions.roles)) {
    const sel = all.get(row.selection);
    if (!sel) continue;
    const loc = `${row.selection}.infra`;
    if (!Object.hasOwn(sel.infra.capabilities, row.capability))
      fail(
        `${loc}.capabilities`,
        `Role ${row.role} requires ${row.selection} capability ${row.capability}`,
      );
    else if (
      !Object.hasOwn(
        ownValue(sel.infra.capabilities, row.capability) ?? {},
        row.purpose,
      )
    )
      fail(
        `${loc}.capabilities`,
        `Role ${row.role} requires ${row.selection} capability ${row.capability} for ${row.purpose}`,
      );
    else if (
      platform.authorization === "iam" &&
      ownValue(
        ownValue(sel.infra.capabilities, row.capability),
        row.purpose,
      ) === null &&
      !sel.manifest.accessFreeCapabilities?.includes(row.capability) &&
      // A capability delivered only as a secret read has no policy output; it must name itself on
      // that secret binding.
      !sel.infra.bindings.some(
        (binding) =>
          binding.kind === "secret" &&
          binding.purpose === row.purpose &&
          (binding.capabilities
            ? binding.capabilities.includes(row.capability)
            : sel.manifest.adapterAuthorization === "secret-binding"),
      )
    )
      fail(
        `${loc}.capabilities`,
        `Role ${row.role} requires ${row.selection} capability ${row.capability} with an IAM policy`,
      );
    if (!Object.hasOwn(sel.infra.resources, row.purpose))
      fail(
        `${loc}.resources`,
        `Role ${row.role} requires ${row.selection} resource ${row.purpose}`,
      );
    const resource = ownValue(sel.infra.resources, row.purpose);
    if (platform.bindingAuthorization === "presence") {
      const matching = sel.infra.bindings.filter(
        (binding) =>
          provesPresence(platform, binding) &&
          binding.purpose === row.purpose &&
          (!binding.capabilities ||
            binding.capabilities.includes(row.capability)),
      );
      if (!matching.length)
        fail(loc, `Role ${row.role} requires a binding for ${row.capability}`);
      if (
        row.requireScoped ||
        matching.some((binding) =>
          binding.requireScopedCapabilities?.includes(row.capability),
        )
      )
        fail(
          loc,
          `Role ${row.role} requires enforced scope for ${row.capability}; whole-resource binding cannot enforce it`,
        );
    }
    if (resource !== undefined)
      checkValue(
        resource,
        row.selection,
        `${loc}.resources.${row.purpose} (role ${row.role})`,
        false,
      );
    const policy = ownValue(
      ownValue(sel.infra.capabilities, row.capability),
      row.purpose,
    );
    if (platform.authorization === "iam" && policy)
      checkValue(
        policy,
        row.selection,
        `${loc}.capabilities.${row.capability}.${row.purpose} (role ${row.role})`,
        false,
      );
  }
  const access = deriveAccessFor(deployment, groups);
  for (const [path, child] of all) {
    if (!path.includes(".")) continue;
    for (const capability of Object.keys(child.infra.capabilities))
      if (
        !access.grants.some(
          (grant) =>
            grant.selection === path && grant.capability === capability,
        )
      )
        fail(
          `${path}.infra.capabilities.${capability}`,
          "Child capability has no active parent-role requirement and cannot be delivered",
        );
    for (const [index, binding] of child.infra.bindings.entries()) {
      if (
        !access.bindings.some(
          (item) => item.selection === path && item.binding === binding,
        )
      )
        fail(
          `${path}.infra.bindings.${index}`,
          "Child binding has no active parent-role requirement and cannot be delivered",
        );
      if (
        platform.bindingAuthorization === "presence" &&
        (binding.requireScopedCapabilities ?? []).some((capability) =>
          access.grants.some(
            (grant) =>
              grant.selection === path && grant.capability === capability,
          ),
        )
      )
        fail(
          `${path}.infra.bindings.${index}`,
          "Child capability requires enforced scope; whole-resource binding cannot enforce it",
        );
    }
  }
  for (const grant of access.grants) {
    if (
      grant.selection.includes(".") &&
      platform.authorization === "iam" &&
      !grant.policyOutput &&
      !(
        all.get(grant.selection)?.manifest.adapterAuthorization ===
          "secret-binding" &&
        all
          .get(grant.selection)
          ?.infra.bindings.some(
            (binding) =>
              binding.kind === "secret" &&
              binding.purpose === grant.purpose &&
              (!binding.capabilities ||
                binding.capabilities.includes(grant.capability)),
          )
      )
    )
      fail(
        `${grant.selection}.infra.capabilities.${grant.capability}.${grant.purpose}`,
        `Child capability for function ${grant.functionId} requires an IAM policy`,
      );
  }
  for (const scoped of access.bindings) {
    checkValue(
      scoped.binding.value,
      scoped.selection,
      `${scoped.selection}.infra.bindings.${scoped.binding.name} (function ${scoped.functionId})`,
      true,
    );
    const key = `${scoped.functionId}:${scoped.binding.name}`;
    const previous = names.get(key);
    const loc = `${scoped.selection}.infra.bindings`;
    if (previous)
      fail(loc, `Duplicate binding ${scoped.binding.name} in function`);
    else names.set(key, loc);
  }
  for (const [kind, required] of Object.entries(
    deployment.requirements ?? {},
  )) {
    const sel = all.get(kind);
    if (!sel && Object.keys(required).length === 0)
      fail(`${kind}.capabilities`, "Unknown selection");
    for (const [cap, expected] of Object.entries(required))
      if (!sel || ownValue(sel.manifest.capabilities, cap) !== expected)
        fail(`${kind}.capabilities.${cap}`, `Requires ${String(expected)}`);
  }
  // The platform consumes these derived values and is built after all adapters.
  for (const item of [...access.grants, ...access.bindings])
    if (item.selection !== "platform")
      moduleGraph.get("platform")?.add(item.selection);
  for (const path of all.keys())
    if (path !== "platform") graph.get("platform")?.add(path);
  function topological(
    edges: Map<string, Set<string>>,
    label: string,
  ): string[] {
    const order: string[] = [];
    const visited = new Set<string>(),
      active = new Set<string>();
    function visit(path: string) {
      if (active.has(path)) {
        fail(path, `${label} dependency cycle`);
        return;
      }
      if (visited.has(path)) return;
      active.add(path);
      for (const dep of [...(edges.get(path) ?? [])].sort()) visit(dep);
      active.delete(path);
      visited.add(path);
      order.push(path);
    }
    for (const path of all.keys()) visit(path);
    return order;
  }
  topological(moduleGraph, "Module");
  const order = topological(graph, "Runtime");
  // Platform checks assume a structurally valid deployment, so they run last.
  if (!issues.length && platform.deploymentIssues)
    try {
      issues.push(...platform.deploymentIssues(deployment));
    } catch (error) {
      fail(
        "platform",
        `Platform check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  return { issues, resolved: deployment, order };
}
export function validateDeployment(
  deployment: unknown,
): DeploymentValidationIssue[] {
  if (
    typeof deployment === "object" &&
    deployment !== null &&
    resolvedOrders.has(deployment as DeploymentConfig)
  )
    return [];
  return inspect(deployment).issues;
}
/** Validates and resolves configuration defaults without resolving Terraform or runtime references. */
export function resolveDeployment(deployment: unknown): ResolvedDeployment {
  if (
    typeof deployment === "object" &&
    deployment !== null &&
    resolvedOrders.has(deployment as DeploymentConfig)
  )
    return deployment as ResolvedDeployment;
  const result = inspect(deployment);
  if (result.issues.length || !result.resolved)
    throw new Error(
      `Invalid deployment: ${result.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
    );
  const snapshot = frozenSnapshot({
    ...result.resolved,
    [resolvedMarker]: true as const,
  });
  resolvedOrders.set(snapshot, result.order ?? []);
  return snapshot;
}
/** Whether a value came out of `resolveDeployment` of this module instance, another copy of core, or neither. */
export function deploymentOrigin(
  value: unknown,
): "this-core" | "other-core" | "unresolved" {
  if (typeof value !== "object" || value === null || !(resolvedMarker in value))
    return "unresolved";
  return resolvedOrders.has(value as unknown as DeploymentConfig)
    ? "this-core"
    : "other-core";
}
export function constructionOrder(deployment: DeploymentConfig): string[] {
  const cached = resolvedOrders.get(deployment);
  if (cached) return [...cached];
  const result = inspect(deployment);
  if (result.issues.length || !result.order)
    throw new Error(
      `Invalid deployment: ${result.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
    );
  return result.order;
}
export function defineDeployment<T extends DeploymentConfig>(
  deployment: T,
): T & ResolvedDeployment {
  return resolveDeployment(deployment) as T & ResolvedDeployment;
}
