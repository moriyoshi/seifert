import type {
  ModuleCall,
  ModuleConfig,
  ResourceConfig,
} from "./plan-schema.js";
import { ownProperty } from "./plan-schema.js";

/**
 * The dependency graph of a plan's configuration, at configuration level (no instance keys).
 *
 * Node ids:
 * - resources: their configuration address (`module.a.aws_s3_bucket.b`, `data.aws_ami.x`);
 * - module input variables: `<module path>.var.<name>`;
 * - module outputs: `<module path>.output.<name>` (`output.<name>` for the root module);
 * - a module call's own arguments (`count`, `for_each`, `depends_on`): `<module path>.call`;
 * - locals: `<module path>.local` (or `local` at the root). Plan JSON does not describe locals, so
 *   this node conservatively depends on everything else in its module.
 *
 * A reference the graph cannot resolve (an unknown keyword, a resource the module does not
 * declare) is treated like a local: it depends on everything in the module. Provider
 * configurations are not followed (TODO(Later)); the exclusion verification step catches a dependency
 * missed that way.
 */
export interface ConfigGraph {
  /** Resource configuration by node id. */
  resources: Map<string, ResourceConfig & { modulePath: string }>;
  /** For each node, the nodes it depends on. */
  dependsOn: Map<string, Set<string>>;
  /** Root module output node ids. */
  rootOutputs: string[];
}

const prefix = (path: string) => (path ? `${path}.` : "");

/** Collect every `references` list in an expressions value, reading own properties only. */
export function collectReferences(
  value: unknown,
  out: string[] = [],
): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectReferences(item, out);
    return out;
  }
  if (value === null || typeof value !== "object") return out;
  for (const key of Object.keys(value)) {
    const child = ownProperty(value, key);
    if (key === "references" && Array.isArray(child)) {
      for (const ref of child) if (typeof ref === "string") out.push(ref);
    } else collectReferences(child, out);
  }
  return out;
}

/** The leading identifier segments of a reference, skipping index brackets. */
function segments(reference: string): string[] | undefined {
  const out: string[] = [];
  let i = 0;
  while (i < reference.length && out.length < 4) {
    const match = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(reference.slice(i));
    if (!match) return out.length ? out : undefined;
    out.push(match[0]);
    i += match[0].length;
    while (reference[i] === "[") {
      if (reference[i + 1] === '"') {
        let j = i + 2;
        while (j < reference.length && reference[j] !== '"')
          j += reference[j] === "\\" ? 2 : 1;
        if (reference[j + 1] !== "]") return undefined;
        i = j + 2;
      } else {
        const close = reference.indexOf("]", i);
        if (close < 0) return undefined;
        i = close + 1;
      }
    }
    if (reference[i] !== ".") break;
    i++;
  }
  return out;
}

interface ModuleScope {
  path: string;
  config: ModuleConfig;
  /** The scope of the calling module, and the name of the call, for non-root modules. */
  parent?: { scope: ModuleScope; name: string; call: ModuleCall };
}

export function buildConfigGraph(root: ModuleConfig): ConfigGraph {
  const resources = new Map<string, ResourceConfig & { modulePath: string }>();
  const dependsOn = new Map<string, Set<string>>();
  const scopes: ModuleScope[] = [];
  const edge = (from: string, to: Iterable<string>) => {
    const set = dependsOn.get(from) ?? new Set<string>();
    dependsOn.set(from, set);
    for (const node of to) if (node !== from) set.add(node);
  };
  const visit = (scope: ModuleScope) => {
    scopes.push(scope);
    for (const resource of scope.config.resources)
      resources.set(`${prefix(scope.path)}${resource.address}`, {
        ...resource,
        modulePath: scope.path,
      });
    for (const [name, call] of scope.config.module_calls)
      visit({
        path: `${prefix(scope.path)}module.${name}`,
        config: call.module,
        parent: { scope, name, call },
      });
  };
  visit({ path: "", config: root });

  /** Every node of a module scope and the modules below it. */
  const subtree = (path: string): string[] => {
    const nodes: string[] = [];
    for (const scope of scopes)
      if (
        path === "" ||
        scope.path === path ||
        scope.path.startsWith(`${path}.`)
      ) {
        for (const resource of scope.config.resources)
          nodes.push(`${prefix(scope.path)}${resource.address}`);
        for (const name of scope.config.outputs.keys())
          nodes.push(`${prefix(scope.path)}output.${name}`);
      }
    return nodes;
  };
  /** The opaque node standing for everything in a module (locals, unresolved references). */
  const opaque = (scope: ModuleScope) => `${prefix(scope.path)}local`;

  const resolve = (scope: ModuleScope, reference: string): string[] => {
    const seg = segments(reference);
    if (!seg?.length) return [opaque(scope)];
    const p = prefix(scope.path);
    const [head, second, third] = seg;
    switch (head) {
      case "count":
      case "each":
      case "self":
      case "path":
      case "terraform":
        return [];
      case "var":
        return scope.parent && second ? [`${p}var.${second}`] : [];
      case "local":
        return [opaque(scope)];
      case "module": {
        const call = second ? scope.config.module_calls.get(second) : undefined;
        if (!call || !second) return [opaque(scope)];
        const child = `${p}module.${second}`;
        if (third && call.module.outputs.has(third))
          return [`${child}.output.${third}`];
        return [...call.module.outputs.keys()].map(
          (o) => `${child}.output.${o}`,
        );
      }
      case "data": {
        const id = `${p}data.${second}.${third}`;
        return resources.has(id) ? [id] : [opaque(scope)];
      }
      default: {
        const id = `${p}${head}.${second}`;
        return resources.has(id) ? [id] : [opaque(scope)];
      }
    }
  };
  /** `depends_on` entries name whole resources or whole modules. */
  const resolveDependsOn = (scope: ModuleScope, entry: string): string[] => {
    const seg = segments(entry);
    if (
      seg?.[0] === "module" &&
      seg[1] &&
      scope.config.module_calls.has(seg[1])
    )
      return subtree(`${prefix(scope.path)}module.${seg[1]}`);
    return resolve(scope, entry);
  };

  for (const scope of scopes) {
    const p = prefix(scope.path);
    const call = scope.parent ? `${p}call` : undefined;
    const local = opaque(scope);
    const moduleNodes: string[] = [];
    for (const resource of scope.config.resources) {
      const id = `${p}${resource.address}`;
      moduleNodes.push(id);
      const refs = collectReferences([
        resource.expressions,
        resource.count_expression,
        resource.for_each_expression,
        resource.provisioners?.map((x) => x.expressions),
      ]);
      edge(
        id,
        refs.flatMap((ref) => resolve(scope, ref)),
      );
      edge(
        id,
        (resource.depends_on ?? []).flatMap((d) => resolveDependsOn(scope, d)),
      );
      if (call) edge(id, [call]);
    }
    for (const [name, output] of scope.config.outputs) {
      const id = scope.path ? `${p}output.${name}` : `output.${name}`;
      moduleNodes.push(id);
      edge(
        id,
        collectReferences(output.expression).flatMap((ref) =>
          resolve(scope, ref),
        ),
      );
    }
    for (const [name] of scope.config.module_calls) {
      const childPath = `${p}module.${name}`;
      for (const node of subtree(childPath))
        if (node.includes(".output.")) moduleNodes.push(node);
    }
    if (scope.parent) {
      const { scope: parent, call: moduleCall } = scope.parent;
      const inputs = moduleCall.expressions;
      if (inputs !== null && typeof inputs === "object")
        for (const input of Object.keys(inputs)) {
          const id = `${p}var.${input}`;
          moduleNodes.push(id);
          edge(
            id,
            collectReferences(ownProperty(inputs, input)).flatMap((ref) =>
              resolve(parent, ref),
            ),
          );
          if (call) edge(id, [call]);
        }
      edge(call as string, [
        ...collectReferences([
          moduleCall.count_expression,
          moduleCall.for_each_expression,
        ]).flatMap((ref) => resolve(parent, ref)),
        ...(moduleCall.depends_on ?? []).flatMap((d) =>
          resolveDependsOn(parent, d),
        ),
      ]);
    }
    // Locals and unresolved references: conservatively, everything else in the module.
    edge(local, [...moduleNodes, ...(call ? [call] : [])]);
  }
  const rootOutputs = [...root.outputs.keys()].map((name) => `output.${name}`);
  return { resources, dependsOn, rootOutputs };
}

/**
 * Every node that depends, directly or transitively, on any of `roots` (roots excluded unless they
 * depend on another root), with the roots each one depends on.
 */
export function dependents(
  graph: ConfigGraph,
  roots: Iterable<string>,
): Map<string, Set<string>> {
  const reverse = new Map<string, Set<string>>();
  for (const [node, deps] of graph.dependsOn)
    for (const dep of deps) {
      const set = reverse.get(dep) ?? new Set<string>();
      reverse.set(dep, set);
      set.add(node);
    }
  const result = new Map<string, Set<string>>();
  for (const root of roots) {
    const queue = [...(reverse.get(root) ?? [])];
    const seen = new Set<string>();
    while (queue.length) {
      const node = queue.pop() as string;
      if (seen.has(node) || node === root) continue;
      seen.add(node);
      const causes = result.get(node) ?? new Set<string>();
      result.set(node, causes);
      causes.add(root);
      queue.push(...(reverse.get(node) ?? []));
    }
  }
  return result;
}
