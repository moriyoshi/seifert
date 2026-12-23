import type { ModuleConfig, Plan } from "./plan-schema.js";

/**
 * A conservative scan of a stack's Terraform sources for what plan JSON does not show
 * (ARCHITECTURE.md, "Provisioners"): `removed` blocks that carry provisioners, and each resource
 * provisioner's `when`.
 *
 * It reads `.tf` (HCL native syntax) and `.tf.json` files only as far as their block structure:
 * top-level `resource` and `removed` blocks and the `provisioner` blocks directly inside them.
 * Expressions are lexed (strings with `${}` / `%{}` templates, heredocs, comments, nested
 * brackets) and skipped, never evaluated.
 *
 * It fails closed. Anything it cannot read with confidence makes the whole scan fail with an issue
 * naming the file and line, and a failed scan must be treated as "unknown": the caller keeps the
 * conservative behaviour (every delete of an unconfigured resource refused, every provisioner
 * possibly creation-time and destroy-time). In particular:
 * - an unterminated string, heredoc, comment or template, an unbalanced bracket, a character the
 *   lexer does not know (including non-ASCII outside strings and comments), or a body item that is
 *   neither `name = expression` nor a block;
 * - a `resource`, `removed` or `provisioner` block whose labels are not plain literals, or with
 *   the wrong number of labels; a `dynamic "provisioner"` block;
 * - a `removed` block without exactly one `from`, a `from` that is not a plain traversal, or one
 *   that names a module or a data source while carrying provisioners;
 * - a duplicate resource address, a duplicate JSON object key, or a JSON structure that is not the
 *   shape Terraform documents for these blocks.
 *
 * A provisioner's `when` is `create` (absent, or the keyword `create`), `destroy` (the keyword
 * `destroy`) or `unknown` (anything else). The quoted forms `"create"` and `"destroy"` count as the
 * keywords: Terraform 1.15.8 accepts them with a deprecation warning. Resources declared in override files
 * (`override.tf`, `*_override.tf` and the `.tf.json` variants) get no provisioner list at all,
 * because overrides replace provisioner blocks; `removed` blocks found there are kept, which can
 * only refuse more.
 */

export interface SourceFile {
  /** The file name within its module directory (no directories). */
  name: string;
  text: string;
}

export interface ModuleSources {
  /** The module path: `""` for the root, else `module.a.module.b` (no instance keys). */
  path: string;
  files: readonly SourceFile[];
}

export type ProvisionerWhen = "create" | "destroy" | "unknown";

export interface ScannedProvisioner {
  type: string;
  when: ProvisionerWhen;
}

export interface ScannedResource {
  /** The configuration address, with the module path (`module.a.aws_s3_bucket.b`). */
  address: string;
  file: string;
  line: number;
  /** In declaration order; `undefined` when the scan cannot tell (override files). */
  provisioners: ScannedProvisioner[] | undefined;
}

export interface ScannedRemovedBlock {
  /** The absolute configuration address the block removes. */
  address: string;
  /** The module the block is declared in. */
  module: string;
  file: string;
  line: number;
  provisioners: ScannedProvisioner[];
}

export interface SourceScan {
  /** The module paths scanned. */
  modules: string[];
  resources: Map<string, ScannedResource>;
  /** `removed` blocks that remove a resource (module removals carry no provisioners). */
  removed: ScannedRemovedBlock[];
}

export interface SourceScanIssue {
  /** `<module path or "root">/<file name>`. */
  file: string;
  line?: number;
  message: string;
}

export type SourceScanResult =
  | { ok: true; scan: SourceScan }
  | { ok: false; issues: SourceScanIssue[] };

class ScanError extends Error {
  constructor(
    message: string,
    readonly line: number | undefined,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------------------------
// HCL native syntax: lexer

type Token =
  | { kind: "ident"; value: string; line: number }
  /** `value` is the literal text when the string has no escapes and no templates. */
  | { kind: "string"; value: string | undefined; line: number }
  /** A heredoc or a number: skipped as a whole. */
  | { kind: "opaque"; line: number }
  | { kind: "punct"; value: string; line: number }
  | { kind: "newline"; line: number };

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_-]/;
const DIGIT = /[0-9]/;
const MULTI_PUNCT = ["...", "==", "!=", "<=", ">=", "=>", "&&", "||"];
const SINGLE_PUNCT = "{}[](),.=:?!+-*/%<>~";

/** Go's `unicode.IsSpace`, which HCL's heredoc end-marker check trims with (`bytes.TrimSpace`). */
const GO_SPACE =
  /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

class Lexer {
  private i = 0;
  private line = 1;
  constructor(private readonly text: string) {}

  private fail(message: string): never {
    throw new ScanError(message, this.line);
  }

  tokens(): Token[] {
    const out: Token[] = [];
    this.expression(out, false);
    return out;
  }

  /**
   * Lex tokens into `out` until the end of the text or, inside a template interpolation, until
   * the `}` that closes it (consumed).
   */
  private expression(out: Token[], interpolation: boolean): void {
    const text = this.text;
    let depth = 0;
    while (this.i < text.length) {
      const c = text[this.i] as string;
      const next = text[this.i + 1];
      if (c === "\n") {
        out.push({ kind: "newline", line: this.line });
        this.line++;
        this.i++;
      } else if (c === " " || c === "\t" || c === "\r") this.i++;
      else if (c === "#" || (c === "/" && next === "/")) {
        while (this.i < text.length && text[this.i] !== "\n") this.i++;
      } else if (c === "/" && next === "*") {
        const end = text.indexOf("*/", this.i + 2);
        if (end < 0) this.fail("unterminated comment");
        for (let j = this.i; j < end; j++) if (text[j] === "\n") this.line++;
        this.i = end + 2;
      } else if (c === '"') out.push(this.quoted());
      else if (c === "<" && next === "<") out.push(this.heredoc());
      else if (IDENT_START.test(c)) {
        const start = this.i;
        while (this.i < text.length && IDENT_PART.test(text[this.i] as string))
          this.i++;
        out.push({
          kind: "ident",
          value: text.slice(start, this.i),
          line: this.line,
        });
      } else if (DIGIT.test(c)) {
        while (this.i < text.length && DIGIT.test(text[this.i] as string))
          this.i++;
        if (text[this.i] === "." && DIGIT.test(text[this.i + 1] ?? "")) {
          this.i++;
          while (this.i < text.length && DIGIT.test(text[this.i] as string))
            this.i++;
        }
        if (text[this.i] === "e" || text[this.i] === "E") {
          let j = this.i + 1;
          if (text[j] === "+" || text[j] === "-") j++;
          if (DIGIT.test(text[j] ?? "")) {
            this.i = j;
            while (this.i < text.length && DIGIT.test(text[this.i] as string))
              this.i++;
          }
        }
        out.push({ kind: "opaque", line: this.line });
      } else {
        const multi = MULTI_PUNCT.find((p) => text.startsWith(p, this.i));
        if (multi) {
          out.push({ kind: "punct", value: multi, line: this.line });
          this.i += multi.length;
          continue;
        }
        if (!SINGLE_PUNCT.includes(c))
          this.fail(`unexpected character ${JSON.stringify(c)}`);
        if (interpolation) {
          if (c === "{") depth++;
          else if (c === "}") {
            if (depth === 0) {
              this.i++;
              return;
            }
            depth--;
          }
        }
        out.push({ kind: "punct", value: c, line: this.line });
        this.i++;
      }
    }
    if (interpolation) this.fail("unterminated template interpolation");
  }

  /** Try to consume a template escape (`$${`, `%%{`) or interpolation; true when consumed. */
  private template(): boolean {
    const text = this.text;
    const c = text[this.i];
    if (c !== "$" && c !== "%") return false;
    if (text[this.i + 1] === c && text[this.i + 2] === "{") {
      this.i += 3;
      return true;
    }
    if (text[this.i + 1] === "{") {
      this.i += 2;
      this.expression([], true);
      return true;
    }
    return false;
  }

  private quoted(): Token {
    const text = this.text;
    const line = this.line;
    this.i++;
    let literal = "";
    let plain = true;
    for (;;) {
      if (this.i >= text.length) this.fail("unterminated string");
      const c = text[this.i] as string;
      if (c === '"') {
        this.i++;
        return { kind: "string", value: plain ? literal : undefined, line };
      }
      if (c === "\n") this.fail("newline in a quoted string");
      if (c === "\\") {
        plain = false;
        if (this.i + 1 >= text.length || text[this.i + 1] === "\n")
          this.fail("unterminated escape in a string");
        this.i += 2;
      } else if (this.template()) plain = false;
      else {
        literal += c;
        this.i++;
      }
    }
  }

  private heredoc(): Token {
    const text = this.text;
    const line = this.line;
    let j = this.i + 2;
    if (text[j] === "-") j++;
    const match = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(text.slice(j));
    if (!match) this.fail("`<<` must start a heredoc");
    const marker = match[0];
    j += marker.length;
    if (text[j] === "\r" && text[j + 1] === "\n") j += 2;
    else if (text[j] === "\n") j++;
    else this.fail("a heredoc's opening marker must end its line");
    this.i = j;
    this.line++;
    let startOfLine = true;
    for (;;) {
      if (this.i >= text.length) this.fail(`unterminated heredoc ${marker}`);
      if (startOfLine) {
        const eol = text.indexOf("\n", this.i);
        const end = eol < 0 ? text.length : eol;
        if (text.slice(this.i, end).replace(GO_SPACE, "") === marker) {
          // Leave the newline for the caller: it ends the attribute.
          this.i = end;
          return { kind: "opaque", line };
        }
      }
      const c = text[this.i];
      if (c === "\n") {
        this.line++;
        this.i++;
        startOfLine = true;
        continue;
      }
      startOfLine = false;
      if (!this.template()) this.i++;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// HCL native syntax: block structure

interface Attribute {
  name: string;
  tokens: Token[];
  line: number;
}

interface Block {
  type: string;
  /** Literal labels; `undefined` for a label that is not a plain literal. */
  labels: (string | undefined)[];
  attributes: Attribute[];
  blocks: Block[];
  line: number;
}

interface Body {
  attributes: Attribute[];
  blocks: Block[];
}

const OPENERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSERS = new Set([")", "]", "}"]);

class Parser {
  private pos = 0;
  constructor(private readonly tokens: Token[]) {}

  /** A method, not a getter, so TypeScript does not narrow it across `pos++`. */
  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private fail(message: string): never {
    const line = (this.peek() ?? this.tokens.at(-1))?.line;
    throw new ScanError(message, line);
  }

  private isPunct(value: string, token = this.peek()): boolean {
    return token?.kind === "punct" && token.value === value;
  }

  file(): Body {
    return this.body(false);
  }

  private body(nested: boolean): Body {
    const body: Body = { attributes: [], blocks: [] };
    for (;;) {
      while (this.peek()?.kind === "newline") this.pos++;
      const token = this.peek();
      if (!token) {
        if (nested) this.fail("unclosed block");
        return body;
      }
      if (this.isPunct("}")) {
        if (!nested) this.fail("unexpected `}`");
        return body;
      }
      if (token.kind !== "ident") this.fail("expected an attribute or a block");
      this.pos++;
      if (this.isPunct("=")) {
        this.pos++;
        body.attributes.push({
          name: token.value,
          tokens: this.expression(),
          line: token.line,
        });
        continue;
      }
      const labels: (string | undefined)[] = [];
      for (;;) {
        const label = this.peek();
        if (label?.kind === "string") labels.push(label.value);
        else if (label?.kind === "ident") labels.push(label.value);
        else break;
        this.pos++;
      }
      if (!this.isPunct("{")) this.fail("expected `=` or a block");
      this.pos++;
      const inner = this.body(true);
      this.pos++; // the closing brace, checked by body()
      const after = this.peek();
      if (after && after.kind !== "newline" && !this.isPunct("}", after))
        this.fail("a block must end its line");
      body.blocks.push({
        type: token.value,
        labels,
        ...inner,
        line: token.line,
      });
    }
  }

  /** The tokens of an expression, up to a newline or a closing `}` outside brackets. */
  private expression(): Token[] {
    const start = this.pos;
    const stack: string[] = [];
    for (;;) {
      const token = this.peek();
      if (!token) {
        if (stack.length) this.fail("unbalanced brackets in an expression");
        break;
      }
      if (token.kind === "newline" && !stack.length) break;
      if (token.kind === "punct") {
        if (token.value === "}" && !stack.length) break;
        const closer = OPENERS[token.value];
        if (closer) stack.push(closer);
        else if (CLOSERS.has(token.value) && stack.pop() !== token.value)
          this.fail("unbalanced brackets in an expression");
      }
      this.pos++;
    }
    if (this.pos === start) this.fail("empty expression");
    return this.tokens.slice(start, this.pos);
  }
}

// ---------------------------------------------------------------------------------------------
// JSON syntax

type JsonObject = { t: "object"; entries: [string, JsonValue][]; line: number };
type JsonValue =
  | JsonObject
  | { t: "array"; items: JsonValue[]; line: number }
  | { t: "string"; value: string; line: number }
  | { t: "scalar"; line: number };

/** A strict JSON reader that keeps key order and refuses duplicate keys. */
class JsonReader {
  private i = 0;
  private line = 1;
  constructor(private readonly text: string) {}

  private fail(message: string): never {
    throw new ScanError(message, this.line);
  }

  document(): JsonValue {
    const value = this.value();
    this.space();
    if (this.i < this.text.length) this.fail("unexpected text after JSON");
    return value;
  }

  private space(): void {
    for (;;) {
      const c = this.text[this.i];
      if (c === "\n") this.line++;
      else if (c !== " " && c !== "\t" && c !== "\r") return;
      this.i++;
    }
  }

  private value(): JsonValue {
    this.space();
    const c = this.text[this.i];
    const line = this.line;
    if (c === "{") {
      this.i++;
      const entries: [string, JsonValue][] = [];
      const keys = new Set<string>();
      this.space();
      if (this.text[this.i] === "}") {
        this.i++;
        return { t: "object", entries, line };
      }
      for (;;) {
        this.space();
        if (this.text[this.i] !== '"') this.fail("expected an object key");
        const key = this.string();
        if (keys.has(key))
          this.fail(`duplicate object key ${JSON.stringify(key)}`);
        keys.add(key);
        this.space();
        if (this.text[this.i] !== ":") this.fail("expected `:`");
        this.i++;
        entries.push([key, this.value()]);
        this.space();
        if (this.text[this.i] === ",") this.i++;
        else if (this.text[this.i] === "}") {
          this.i++;
          return { t: "object", entries, line };
        } else this.fail("expected `,` or `}`");
      }
    }
    if (c === "[") {
      this.i++;
      const items: JsonValue[] = [];
      this.space();
      if (this.text[this.i] === "]") {
        this.i++;
        return { t: "array", items, line };
      }
      for (;;) {
        items.push(this.value());
        this.space();
        if (this.text[this.i] === ",") this.i++;
        else if (this.text[this.i] === "]") {
          this.i++;
          return { t: "array", items, line };
        } else this.fail("expected `,` or `]`");
      }
    }
    if (c === '"') return { t: "string", value: this.string(), line };
    const scalar =
      /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(
        this.text.slice(this.i),
      );
    if (!scalar) this.fail("unexpected JSON value");
    this.i += scalar[0].length;
    return { t: "scalar", line };
  }

  private string(): string {
    const start = this.i;
    this.i++;
    for (;;) {
      const c = this.text[this.i];
      if (c === undefined) this.fail("unterminated string");
      if (c === '"') break;
      if (c < " ") this.fail("control character in a string");
      this.i += c === "\\" ? 2 : 1;
    }
    this.i++;
    try {
      return JSON.parse(this.text.slice(start, this.i)) as string;
    } catch {
      this.fail("malformed string");
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Extraction

interface ModuleFindings {
  resources: {
    name: string;
    line: number;
    provisioners: ScannedProvisioner[];
  }[];
  removed: {
    from: string[];
    line: number;
    provisioners: ScannedProvisioner[];
  }[];
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Split a `from` traversal into its steps and check its shape. */
function removedTarget(
  steps: string[],
  hasProvisioners: boolean,
  line: number,
): string[] | undefined {
  let i = 0;
  while (steps[i] === "module") {
    if (!steps[i + 1]) throw new ScanError("malformed `from`", line);
    i += 2;
  }
  const rest = steps.slice(i);
  if (rest.length === 0) {
    if (hasProvisioners)
      throw new ScanError(
        "a removed block for a module cannot carry provisioners",
        line,
      );
    return undefined;
  }
  if (rest.length !== 2 || rest[0] === "data")
    throw new ScanError(
      "`from` must name a managed resource or a module",
      line,
    );
  return steps;
}

function nativeWhen(provisioner: Block): ProvisionerWhen {
  const whens = provisioner.attributes.filter((a) => a.name === "when");
  if (!whens.length) return "create";
  const tokens = whens.length === 1 ? (whens[0] as Attribute).tokens : [];
  const token = tokens[0];
  // Terraform reads the quoted keywords ("destroy") the same way, with a deprecation warning.
  if (
    tokens.length === 1 &&
    (token?.kind === "ident" || token?.kind === "string") &&
    (token.value === "create" || token.value === "destroy")
  )
    return token.value;
  return "unknown";
}

function nativeProvisioners(block: Block): ScannedProvisioner[] {
  const out: ScannedProvisioner[] = [];
  for (const child of block.blocks) {
    if (child.type === "dynamic") {
      // A non-literal label could name `provisioner`; Terraform refuses dynamic provisioners.
      if (child.labels[0] === undefined || child.labels[0] === "provisioner")
        throw new ScanError(
          "a dynamic provisioner block (or a dynamic block with a non-literal label) is not supported",
          child.line,
        );
      continue;
    }
    if (child.type !== "provisioner") continue;
    const type = child.labels[0];
    if (child.labels.length !== 1 || type === undefined)
      throw new ScanError(
        "a provisioner block needs one literal label",
        child.line,
      );
    out.push({ type, when: nativeWhen(child) });
  }
  return out;
}

function scanNative(text: string): ModuleFindings {
  const body = new Parser(new Lexer(text).tokens()).file();
  const findings: ModuleFindings = { resources: [], removed: [] };
  for (const block of body.blocks) {
    if (block.type === "resource") {
      const [type, name] = block.labels;
      if (block.labels.length !== 2 || type === undefined || name === undefined)
        throw new ScanError(
          "a resource block needs two literal labels",
          block.line,
        );
      findings.resources.push({
        name: `${type}.${name}`,
        line: block.line,
        provisioners: nativeProvisioners(block),
      });
    } else if (block.type === "removed") {
      if (block.labels.length)
        throw new ScanError("a removed block takes no labels", block.line);
      const froms = block.attributes.filter((a) => a.name === "from");
      if (froms.length !== 1)
        throw new ScanError(
          "a removed block needs exactly one `from`",
          block.line,
        );
      const tokens = (froms[0] as Attribute).tokens;
      const steps: string[] = [];
      for (const [i, token] of tokens.entries()) {
        const step = i % 2 === 0 && token.kind === "ident";
        const dot =
          i % 2 === 1 && token.kind === "punct" && token.value === ".";
        if (!step && !dot)
          throw new ScanError(
            "`from` must be a plain address without instance keys",
            token.line,
          );
        if (token.kind === "ident") steps.push(token.value);
      }
      if (tokens.length % 2 === 0)
        throw new ScanError("malformed `from`", block.line);
      const provisioners = nativeProvisioners(block);
      const from = removedTarget(steps, provisioners.length > 0, block.line);
      if (from) findings.removed.push({ from, line: block.line, provisioners });
    }
  }
  return findings;
}

/** A JSON block value: one object, or an array of objects. */
function jsonBodies(value: JsonValue): JsonObject[] {
  if (value.t === "object") return [value];
  if (value.t === "array" && value.items.every((item) => item.t === "object"))
    return value.items as JsonObject[];
  throw new ScanError(
    "expected a block object or an array of them",
    value.line,
  );
}

function jsonEntry(body: JsonObject, key: string): JsonValue | undefined {
  return body.entries.find(([k]) => k === key)?.[1];
}

function jsonLabelled(
  value: JsonValue,
): { label: string; value: JsonValue; line: number }[] {
  const out: { label: string; value: JsonValue; line: number }[] = [];
  for (const object of jsonBodies(value))
    for (const [label, inner] of object.entries) {
      if (label === "//")
        throw new ScanError(
          "a comment where a block label belongs is not supported",
          object.line,
        );
      out.push({ label, value: inner, line: inner.line });
    }
  return out;
}

function jsonProvisioners(body: JsonObject): ScannedProvisioner[] {
  if (jsonEntry(body, "dynamic"))
    for (const { label, line } of jsonLabelled(
      jsonEntry(body, "dynamic") as JsonValue,
    ))
      if (label === "provisioner")
        throw new ScanError(
          "a dynamic provisioner block is not supported",
          line,
        );
  const value = jsonEntry(body, "provisioner");
  if (!value) return [];
  const out: ScannedProvisioner[] = [];
  for (const { label, value: inner } of jsonLabelled(value))
    for (const provisioner of jsonBodies(inner)) {
      const when = jsonEntry(provisioner, "when");
      out.push({
        type: label,
        when:
          when === undefined
            ? "create"
            : when.t === "string" &&
                (when.value === "create" || when.value === "destroy")
              ? when.value
              : "unknown",
      });
    }
  return out;
}

function scanJson(text: string): ModuleFindings {
  const root = new JsonReader(text).document();
  if (root.t !== "object")
    throw new ScanError("a .tf.json file must hold an object", root.line);
  const findings: ModuleFindings = { resources: [], removed: [] };
  for (const [key, value] of root.entries) {
    if (key === "resource") {
      for (const type of jsonLabelled(value))
        for (const name of jsonLabelled(type.value)) {
          const [body, ...more] = jsonBodies(name.value);
          if (!body || more.length)
            throw new ScanError(
              `resource ${type.label}.${name.label} is declared more than once`,
              name.line,
            );
          findings.resources.push({
            name: `${type.label}.${name.label}`,
            line: name.line,
            provisioners: jsonProvisioners(body),
          });
        }
    } else if (key === "removed") {
      for (const body of jsonBodies(value)) {
        const from = jsonEntry(body, "from");
        if (from?.t !== "string")
          throw new ScanError(
            "a removed block needs a string `from`",
            body.line,
          );
        const steps = from.value.split(".");
        if (!steps.every((step) => IDENT.test(step)))
          throw new ScanError(
            "`from` must be a plain address without instance keys",
            from.line,
          );
        const provisioners = jsonProvisioners(body);
        const target = removedTarget(steps, provisioners.length > 0, body.line);
        if (target)
          findings.removed.push({
            from: target,
            line: body.line,
            provisioners,
          });
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------
// Modules

const MODULE_PATH =
  /^module\.[A-Za-z_][A-Za-z0-9_-]*(?:\.module\.[A-Za-z_][A-Za-z0-9_-]*)*$/;

/** Files Terraform ignores in a module directory (`configs.IsIgnoredFile`). */
function ignored(name: string): boolean {
  return (
    name.startsWith(".") ||
    name.endsWith("~") ||
    (name.startsWith("#") && name.endsWith("#"))
  );
}

/** The configuration file kind of a module file, or `undefined` for files Terraform does not load. */
export function configurationFileKind(
  name: string,
): { syntax: "native" | "json"; override: boolean } | undefined {
  if (ignored(name)) return undefined;
  const syntax = name.endsWith(".tf.json")
    ? "json"
    : name.endsWith(".tf")
      ? "native"
      : undefined;
  if (!syntax) return undefined;
  const base = name.slice(0, -(syntax === "json" ? 8 : 3));
  return {
    syntax,
    override: base === "override" || base.endsWith("_override"),
  };
}

/**
 * Scan every module of a configuration. `modules` must list each module path the configuration
 * instantiates (see `scanCoverageIssues`), each with the files of its directory.
 */
export function scanModuleSources(
  modules: readonly ModuleSources[],
): SourceScanResult {
  const issues: SourceScanIssue[] = [];
  const scan: SourceScan = { modules: [], resources: new Map(), removed: [] };
  const seenModules = new Set<string>();
  for (const module of modules) {
    const label = module.path || "root";
    if (module.path !== "" && !MODULE_PATH.test(module.path)) {
      issues.push({
        file: label,
        message: "malformed module path",
      });
      continue;
    }
    if (seenModules.has(module.path)) {
      issues.push({ file: label, message: "module scanned twice" });
      continue;
    }
    seenModules.add(module.path);
    scan.modules.push(module.path);
    const prefix = module.path ? `${module.path}.` : "";
    const overridden = new Set<string>();
    for (const file of module.files) {
      const kind = configurationFileKind(file.name);
      if (!kind) continue;
      const where = `${label}/${file.name}`;
      let findings: ModuleFindings;
      try {
        findings =
          kind.syntax === "json" ? scanJson(file.text) : scanNative(file.text);
      } catch (error) {
        if (!(error instanceof ScanError)) throw error;
        issues.push({
          file: where,
          ...(error.line === undefined ? {} : { line: error.line }),
          message: error.message,
        });
        continue;
      }
      for (const resource of findings.resources) {
        const address = `${prefix}${resource.name}`;
        if (kind.override) {
          overridden.add(address);
          continue;
        }
        if (scan.resources.has(address)) {
          issues.push({
            file: where,
            line: resource.line,
            message: `resource ${resource.name} is declared more than once`,
          });
          continue;
        }
        scan.resources.set(address, {
          address,
          file: where,
          line: resource.line,
          provisioners: resource.provisioners,
        });
      }
      for (const removed of findings.removed)
        scan.removed.push({
          address: `${prefix}${removed.from.join(".")}`,
          module: module.path,
          file: where,
          line: removed.line,
          provisioners: removed.provisioners,
        });
    }
    for (const address of overridden) {
      const resource = scan.resources.get(address);
      if (resource) resource.provisioners = undefined;
    }
  }
  if (issues.length) return { ok: false, issues };
  scan.modules.sort();
  return { ok: true, scan };
}

/** Every module path a plan's configuration instantiates, root (`""`) first. */
export function planModulePaths(plan: Plan): string[] {
  const out: string[] = [];
  const visit = (path: string, module: ModuleConfig) => {
    out.push(path);
    for (const [name, call] of module.module_calls)
      visit(`${path ? `${path}.` : ""}module.${name}`, call.module);
  };
  visit("", plan.configuration.root_module);
  return out;
}

/**
 * Modules the plan instantiates that the scan did not read. Any issue means the scan does not
 * describe the configuration and must not be used.
 */
export function scanCoverageIssues(
  scan: SourceScan,
  plan: Plan,
): SourceScanIssue[] {
  const scanned = new Set(scan.modules);
  return planModulePaths(plan)
    .filter((path) => !scanned.has(path))
    .map((path) => ({
      file: path || "root",
      message:
        "the plan's configuration has this module but the scan did not read it",
    }));
}
