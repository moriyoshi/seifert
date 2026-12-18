/**
 * Terraform provider versions and version constraints, as used in provider requirements and
 * Seifert's provider allow-list. Parsing is strict; anything unusual is refused, never guessed.
 *
 * Semantics follow Terraform's documentation:
 * - `=` (or no operator), `!=`, `>`, `>=`, `<`, `<=`; missing minor and patch components are zero.
 * - `~>` lets only the rightmost given component increment: `~> 1.2.3` is `>= 1.2.3, < 1.3.0` and
 *   `~> 1.2` is `>= 1.2.0, < 2.0.0`. Seifert reads `~> 1` as `>= 1.0.0, < 2.0.0` (the narrower of
 *   the possible readings).
 * - A prerelease version satisfies a constraint set only when one of its constraints is an exact
 *   match for it; inexact operators never select prereleases.
 */

export interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const NUMBER = "(0|[1-9][0-9]*)";
const PRERELEASE_ID = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
const VERSION = new RegExp(
  `^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?$`,
);
const PARTIAL = new RegExp(
  `^${NUMBER}(?:\\.${NUMBER}(?:\\.${NUMBER}(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?)?)?$`,
);

function toNumber(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : Number.NaN;
}

/** Parse a full `MAJOR.MINOR.PATCH[-PRERELEASE]` version. Build metadata is refused. */
export function parseVersion(text: string): Version | undefined {
  const match = VERSION.exec(text);
  if (!match) return undefined;
  const [major, minor, patch] = [match[1], match[2], match[3]].map(toNumber);
  if ([major, minor, patch].some((n) => n === undefined || Number.isNaN(n)))
    return undefined;
  return {
    major: major as number,
    minor: minor as number,
    patch: patch as number,
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function comparePrerelease(a: string[], b: string[]): number {
  if (!a.length || !b.length) return a.length ? -1 : b.length ? 1 : 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i] as string;
    const y = b[i] as string;
    const xn = /^[0-9]+$/.test(x);
    const yn = /^[0-9]+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d) return Math.sign(d);
    } else if (xn !== yn) return xn ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

/** Semantic-version precedence: negative, zero or positive. */
export function compareVersions(a: Version, b: Version): number {
  return (
    Math.sign(a.major - b.major) ||
    Math.sign(a.minor - b.minor) ||
    Math.sign(a.patch - b.patch) ||
    comparePrerelease(a.prerelease, b.prerelease)
  );
}

export type ConstraintOperator = "=" | "!=" | ">" | ">=" | "<" | "<=" | "~>";

export interface VersionConstraint {
  operator: ConstraintOperator;
  version: Version;
  /** How many numeric components were written (1 to 3). */
  components: number;
}

const CONSTRAINT = /^(=|!=|>=|<=|>|<|~>)?\s*(\S+)$/;

/** Parse a comma-separated constraint string, or return an error message. */
export function parseConstraints(
  text: string,
): VersionConstraint[] | { error: string } {
  const parts = text.split(",").map((part) => part.trim());
  if (!parts.length || parts.some((part) => part === ""))
    return { error: `empty constraint in ${JSON.stringify(text)}` };
  const constraints: VersionConstraint[] = [];
  for (const part of parts) {
    const match = CONSTRAINT.exec(part);
    const partial = match ? PARTIAL.exec(match[2] as string) : null;
    if (!match || !partial)
      return { error: `malformed version constraint ${JSON.stringify(part)}` };
    const operator = (match[1] ?? "=") as ConstraintOperator;
    const numbers = [partial[1], partial[2], partial[3]].map(toNumber);
    if (numbers.some((n) => Number.isNaN(n)))
      return { error: `malformed version constraint ${JSON.stringify(part)}` };
    const components = numbers.filter((n) => n !== undefined).length;
    const prerelease = partial[4] ? partial[4].split(".") : [];
    if (prerelease.length && operator !== "=")
      return {
        error: `a prerelease may only be named by an exact constraint: ${JSON.stringify(part)}`,
      };
    constraints.push({
      operator,
      components,
      version: {
        major: numbers[0] ?? 0,
        minor: numbers[1] ?? 0,
        patch: numbers[2] ?? 0,
        prerelease,
      },
    });
  }
  return constraints;
}

function satisfiesOne(version: Version, c: VersionConstraint): boolean {
  const d = compareVersions(version, c.version);
  switch (c.operator) {
    case "=":
      return d === 0;
    case "!=":
      return d !== 0;
    case ">":
      return d > 0;
    case ">=":
      return d >= 0;
    case "<":
      return d < 0;
    case "<=":
      return d <= 0;
    case "~>": {
      if (d < 0) return false;
      const upper: Version =
        c.components === 3
          ? {
              major: c.version.major,
              minor: c.version.minor + 1,
              patch: 0,
              prerelease: [],
            }
          : { major: c.version.major + 1, minor: 0, patch: 0, prerelease: [] };
      return compareVersions(version, upper) < 0;
    }
  }
}

/** Whether a version satisfies every constraint, with Terraform's prerelease rule. */
export function satisfiesConstraints(
  version: Version,
  constraints: readonly VersionConstraint[],
): boolean {
  if (
    version.prerelease.length &&
    !constraints.some(
      (c) => c.operator === "=" && compareVersions(version, c.version) === 0,
    )
  )
    return false;
  return constraints.every((c) => satisfiesOne(version, c));
}
