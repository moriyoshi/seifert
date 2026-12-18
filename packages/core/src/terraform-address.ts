/**
 * Terraform resource instance addresses as they appear in plan JSON (`address`, `module_address`),
 * for example `module.app["a"].module.db[0].data.aws_ami.base["x"]`. Parsing is strict: anything
 * that is not a well-formed address is refused rather than guessed at.
 */

export type InstanceKey = string | number;

export interface ModuleStep {
  name: string;
  key?: InstanceKey;
}

export interface ResourceInstanceAddress {
  modules: ModuleStep[];
  mode: "managed" | "data";
  type: string;
  name: string;
  key?: InstanceKey;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*/;

/** A cursor over an address string. Each reader returns `undefined` on malformed input. */
class Reader {
  position = 0;
  constructor(readonly text: string) {}
  done(): boolean {
    return this.position === this.text.length;
  }
  peek(): string | undefined {
    return this.text[this.position];
  }
  identifier(): string | undefined {
    const match = IDENTIFIER.exec(this.text.slice(this.position));
    if (!match) return undefined;
    this.position += match[0].length;
    return match[0];
  }
  literal(value: string): boolean {
    if (!this.text.startsWith(value, this.position)) return false;
    this.position += value.length;
    return true;
  }
  /** `[0]` or `["key"]`; the string uses JSON escapes, as Terraform renders it. */
  key(): InstanceKey | undefined {
    if (!this.literal("[")) return undefined;
    let key: InstanceKey | undefined;
    if (this.peek() === '"') {
      let end = this.position + 1;
      while (end < this.text.length && this.text[end] !== '"')
        end += this.text[end] === "\\" ? 2 : 1;
      if (end >= this.text.length) return undefined;
      try {
        key = JSON.parse(this.text.slice(this.position, end + 1)) as string;
      } catch {
        return undefined;
      }
      this.position = end + 1;
    } else {
      const match = /^(0|[1-9][0-9]*)/.exec(this.text.slice(this.position));
      if (!match) return undefined;
      key = Number(match[0]);
      if (!Number.isSafeInteger(key)) return undefined;
      this.position += match[0].length;
    }
    return this.literal("]") ? key : undefined;
  }
}

function readModules(reader: Reader): ModuleStep[] | undefined {
  const modules: ModuleStep[] = [];
  while (reader.text.startsWith("module.", reader.position)) {
    reader.literal("module.");
    const name = reader.identifier();
    if (!name) return undefined;
    const step: ModuleStep = { name };
    if (reader.peek() === "[") {
      const key = reader.key();
      if (key === undefined) return undefined;
      step.key = key;
    }
    modules.push(step);
    if (!reader.literal(".")) return reader.done() ? modules : undefined;
  }
  return modules;
}

/** Parse a resource instance address, or return `undefined` when it is malformed. */
export function parseInstanceAddress(
  address: string,
): ResourceInstanceAddress | undefined {
  const reader = new Reader(address);
  const modules = readModules(reader);
  if (!modules || reader.done()) return undefined;
  let mode: "managed" | "data" = "managed";
  if (reader.text.startsWith("data.", reader.position)) {
    reader.literal("data.");
    mode = "data";
  }
  const type = reader.identifier();
  if (!type || !reader.literal(".")) return undefined;
  const name = reader.identifier();
  if (!name) return undefined;
  const result: ResourceInstanceAddress = { modules, mode, type, name };
  if (reader.peek() === "[") {
    const key = reader.key();
    if (key === undefined) return undefined;
    result.key = key;
  }
  return reader.done() ? result : undefined;
}

/** Parse a module instance address (`module.a["x"].module.b`), or `undefined` when malformed. */
export function parseModuleAddress(address: string): ModuleStep[] | undefined {
  if (address === "") return [];
  const reader = new Reader(address);
  const modules = readModules(reader);
  return modules && reader.done() && modules.length > 0 ? modules : undefined;
}

/** The module path without instance keys: `module.a.module.b`, or `""` for the root module. */
export function modulePath(modules: readonly ModuleStep[]): string {
  return modules.map((step) => `module.${step.name}`).join(".");
}

/** The configuration address of an instance: its module path and resource without instance keys. */
export function configAddress(address: ResourceInstanceAddress): string {
  const path = modulePath(address.modules);
  const resource = `${address.mode === "data" ? "data." : ""}${address.type}.${address.name}`;
  return path ? `${path}.${resource}` : resource;
}

const formatKey = (key: InstanceKey | undefined): string =>
  key === undefined
    ? ""
    : typeof key === "number"
      ? `[${key}]`
      : `[${JSON.stringify(key)}]`;

/** Render an instance address the way Terraform does. */
export function formatInstanceAddress(
  address: ResourceInstanceAddress,
): string {
  const modules = address.modules
    .map((step) => `module.${step.name}${formatKey(step.key)}.`)
    .join("");
  const mode = address.mode === "data" ? "data." : "";
  return `${modules}${mode}${address.type}.${address.name}${formatKey(address.key)}`;
}

/** Whether `path` (keys stripped) is `scope` itself or nested inside it; `root` means the root module only. */
export function moduleInScope(path: string, scope: string): boolean {
  if (scope === "root") return path === "";
  return path === scope || path.startsWith(`${scope}.`);
}

/** A module scope as written in policy: `root`, or a module path without instance keys. */
export function isModuleScope(value: string): boolean {
  if (value === "root") return true;
  const modules = parseModuleAddress(value);
  return modules?.every((step) => step.key === undefined) === true;
}
