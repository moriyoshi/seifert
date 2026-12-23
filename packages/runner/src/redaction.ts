/**
 * Output and artifact scanning (ARCHITECTURE.md, "Runner"): Terraform's output and the plan JSON are
 * scanned for credential patterns and for secret values the runner knows (the credentials it
 * serves, the endpoint's token, source tokens). A match aborts the job, and the matched text is
 * never emitted: a stream holds back its last `maxLength - 1` characters until the next chunk shows
 * they cannot start a match, so a secret split across chunks is still caught before any of it is
 * passed on. Findings name the pattern and offset only, never the value.
 *
 * What it cannot catch: a known value that configuration transforms (`base64encode`, `reverse`)
 * before it reaches the output. The design keeps raw credentials out of Terraform's reach for that
 * reason; scanning is the second line.
 */

export interface SecretPattern {
  name: string;
  /** A regular expression source; it is compiled with the `g` flag (plus `flags`). */
  source: string;
  flags?: string;
  /** The longest text a match can span, including any lookbehind context. */
  maxLength: number;
}

/**
 * Patterns for credentials. AWS unique IDs (`AROA`, `AIDA` and so on) are not secrets and legitimately
 * appear in plans, so only access key IDs (`AKIA` long-term, `ASIA` temporary) are matched. PEM
 * private keys are not matched by default: `tls_private_key` keeps them in state, and the plan JSON
 * carries prior state, so such stacks could never plan.
 */
export const DEFAULT_SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    name: "aws-access-key-id",
    source: "(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}",
    maxLength: 21,
  },
  {
    name: "aws-secret-access-key",
    source:
      "(?:aws_?secret_?access_?key|secret_?access_?key)[\"']?\\s{0,4}[:=]\\s{0,4}[\"']?[A-Za-z0-9/+]{40}",
    flags: "i",
    maxLength: 90,
  },
  {
    name: "github-token",
    source: "(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82})",
    maxLength: 93,
  },
];

export interface SecretFinding {
  pattern: string;
  /** Offset of the match in the scanned stream or text. */
  offset: number;
}

/** Known values shorter than this would match by accident. */
export const MIN_KNOWN_VALUE_LENGTH = 8;

interface Known {
  name: string;
  values: string[];
}

export class SecretScanner {
  private readonly patterns: { name: string; regex: RegExp }[];
  private readonly patternLength: number;
  private readonly known: Known[] = [];
  private knownLength = 0;

  constructor(patterns: readonly SecretPattern[] = DEFAULT_SECRET_PATTERNS) {
    this.patterns = patterns.map((p) => ({
      name: p.name,
      regex: new RegExp(p.source, `g${p.flags ?? ""}`),
    }));
    this.patternLength = Math.max(1, ...patterns.map((p) => p.maxLength));
  }

  /** The longest text a match can span. */
  get maxLength(): number {
    return Math.max(this.patternLength, this.knownLength);
  }

  /**
   * Register a value that must never appear in output. Its JSON-escaped form is matched too, since
   * the plan JSON is JSON. Register before the value can reach Terraform.
   */
  addKnownValue(name: string, value: string): void {
    if (value.length < MIN_KNOWN_VALUE_LENGTH)
      throw new Error(
        `known value ${name} is shorter than ${MIN_KNOWN_VALUE_LENGTH} characters and cannot be scanned for`,
      );
    const escaped = JSON.stringify(value).slice(1, -1);
    const values = escaped === value ? [value] : [value, escaped];
    this.known.push({ name, values });
    this.knownLength = Math.max(
      this.knownLength,
      ...values.map((v) => v.length),
    );
  }

  /** The first finding in `text`, by offset. */
  scan(text: string, base = 0): SecretFinding | undefined {
    let best: SecretFinding | undefined;
    const consider = (pattern: string, index: number) => {
      if (index >= 0 && (!best || index + base < best.offset))
        best = { pattern, offset: index + base };
    };
    for (const { name, regex } of this.patterns) {
      regex.lastIndex = 0;
      const match = regex.exec(text);
      if (match) consider(name, match.index);
    }
    for (const { name, values } of this.known)
      for (const value of values)
        consider(`known:${name}`, text.indexOf(value));
    return best;
  }

  stream(): SecretStream {
    return new SecretStream(this);
  }
}

/** Scanning state for one output stream. */
export class SecretStream {
  private pending = "";
  /** The last emitted character: lookbehind context for the next scan. */
  private context = "";
  private offset = 0;
  private found: SecretFinding | undefined;

  constructor(private readonly scanner: SecretScanner) {}

  get finding(): SecretFinding | undefined {
    return this.found;
  }

  /** Scan a chunk; returns the text that is now safe to pass on (none once a finding was made). */
  push(chunk: string): string {
    if (this.found) return "";
    const buffer = this.pending + chunk;
    const start = this.offset - this.pending.length;
    const finding = this.scanner.scan(
      this.context + buffer,
      start - this.context.length,
    );
    if (finding) {
      this.found = finding;
      this.pending = "";
      return "";
    }
    const hold = Math.min(buffer.length, this.scanner.maxLength - 1);
    const emit = buffer.slice(0, buffer.length - hold);
    this.pending = buffer.slice(buffer.length - hold);
    if (emit) this.context = emit.slice(-1);
    this.offset += chunk.length;
    return emit;
  }

  /** The held-back rest, once the stream has ended. */
  end(): string {
    if (this.found) return "";
    const rest = this.pending;
    this.pending = "";
    return rest;
  }
}
