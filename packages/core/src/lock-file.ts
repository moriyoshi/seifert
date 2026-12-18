/**
 * A deliberately small parser for `.terraform.lock.hcl`. It accepts only what `terraform init`
 * writes: comments, and `provider "<source>" { ... }` blocks with `version`, `constraints` and
 * `hashes`. Anything else (other blocks or attributes, interpolation, escapes, heredocs) is refused
 * with the line it was found on, rather than guessed at.
 */

export interface LockedProvider {
  source: string;
  version: string;
  constraints?: string;
  hashes: string[];
}

export type LockFileResult =
  | { ok: true; providers: LockedProvider[] }
  | { ok: false; error: string };

type Token =
  | { kind: "ident"; value: string; line: number }
  | { kind: "string"; value: string; line: number }
  | { kind: "punct"; value: "{" | "}" | "[" | "]" | "=" | ","; line: number }
  | { kind: "newline"; line: number };

/** Provider source addresses as the lock file writes them: `hostname/namespace/type`, lowercase. */
export const PROVIDER_SOURCE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\/[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?\/[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/;

const HASH = /^(?:h1:[A-Za-z0-9+/]+=*|zh:[0-9a-f]{64})$/;

class LockFileError extends Error {}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let i = 0;
  const fail = (message: string): never => {
    throw new LockFileError(`line ${line}: ${message}`);
  };
  while (i < text.length) {
    const c = text[i] as string;
    if (c === "\n") {
      tokens.push({ kind: "newline", line });
      line++;
      i++;
    } else if (c === " " || c === "\t" || c === "\r") i++;
    else if (c === "#" || (c === "/" && text[i + 1] === "/")) {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) fail("unterminated comment");
      for (let j = i; j < end; j++) if (text[j] === "\n") line++;
      i = end + 2;
    } else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\") fail("escapes are not supported");
        if (text[j] === "\n") fail("unterminated string");
        if ((text[j] === "$" || text[j] === "%") && text[j + 1] === "{")
          fail("templates are not supported");
        j++;
      }
      if (j >= text.length) fail("unterminated string");
      tokens.push({ kind: "string", value: text.slice(i + 1, j), line });
      i = j + 1;
    } else if ("{}[]=,".includes(c)) {
      tokens.push({
        kind: "punct",
        value: c as "{" | "}" | "[" | "]" | "=" | ",",
        line,
      });
      i++;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < text.length && /[A-Za-z0-9_-]/.test(text[j] as string)) j++;
      tokens.push({ kind: "ident", value: text.slice(i, j), line });
      i = j;
    } else fail(`unexpected character ${JSON.stringify(c)}`);
  }
  return tokens;
}

/** Parse the contents of a `.terraform.lock.hcl` file. */
export function parseLockFile(text: string): LockFileResult {
  let tokens: Token[];
  try {
    tokens = tokenize(text);
  } catch (error) {
    if (error instanceof LockFileError)
      return { ok: false, error: error.message };
    throw error;
  }
  let i = 0;
  const providers: LockedProvider[] = [];
  const fail = (token: Token | undefined, message: string): LockFileResult => ({
    ok: false,
    error: `line ${token?.line ?? "end"}: ${message}`,
  });
  const skipNewlines = () => {
    while (tokens[i]?.kind === "newline") i++;
  };
  const isPunct = (token: Token | undefined, value: string) =>
    token?.kind === "punct" && token.value === value;
  skipNewlines();
  while (i < tokens.length) {
    const head = tokens[i];
    if (head?.kind !== "ident" || head.value !== "provider")
      return fail(head, "expected a provider block");
    const label = tokens[i + 1];
    if (label?.kind !== "string")
      return fail(label, "expected the provider source");
    if (!PROVIDER_SOURCE.test(label.value))
      return fail(
        label,
        `invalid provider source ${JSON.stringify(label.value)}`,
      );
    if (providers.some((p) => p.source === label.value))
      return fail(label, `duplicate provider ${label.value}`);
    if (!isPunct(tokens[i + 2], "{")) return fail(tokens[i + 2], "expected {");
    i += 3;
    const attributes = new Map<string, string | string[]>();
    for (;;) {
      skipNewlines();
      const name = tokens[i];
      if (isPunct(name, "}")) {
        i++;
        break;
      }
      if (name?.kind !== "ident") return fail(name, "expected an attribute");
      if (!["version", "constraints", "hashes"].includes(name.value))
        return fail(name, `unsupported attribute ${name.value}`);
      if (attributes.has(name.value))
        return fail(name, `duplicate attribute ${name.value}`);
      if (!isPunct(tokens[i + 1], "="))
        return fail(tokens[i + 1], "expected =");
      i += 2;
      if (name.value === "hashes") {
        if (!isPunct(tokens[i], "[")) return fail(tokens[i], "expected [");
        i++;
        const hashes: string[] = [];
        for (;;) {
          skipNewlines();
          const item = tokens[i];
          if (isPunct(item, "]")) {
            i++;
            break;
          }
          if (item?.kind !== "string") return fail(item, "expected a hash");
          if (!HASH.test(item.value))
            return fail(item, `unsupported hash ${JSON.stringify(item.value)}`);
          hashes.push(item.value);
          i++;
          skipNewlines();
          if (isPunct(tokens[i], ",")) i++;
          else if (!isPunct(tokens[i], "]"))
            return fail(tokens[i], "expected , or ]");
        }
        attributes.set(name.value, hashes);
      } else {
        const value = tokens[i];
        if (value?.kind !== "string") return fail(value, "expected a string");
        attributes.set(name.value, value.value);
        i++;
      }
      const end = tokens[i];
      if (end?.kind !== "newline" && !isPunct(end, "}"))
        return fail(end, "expected the end of the line");
    }
    const version = attributes.get("version");
    if (typeof version !== "string")
      return fail(head, `provider ${label.value} has no version`);
    const provider: LockedProvider = {
      source: label.value,
      version,
      hashes: (attributes.get("hashes") as string[] | undefined) ?? [],
    };
    const constraints = attributes.get("constraints");
    if (typeof constraints === "string") provider.constraints = constraints;
    providers.push(provider);
    skipNewlines();
  }
  return { ok: true, providers };
}
