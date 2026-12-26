// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/auth-settings.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// Kept: issuers and their rules, grant conditions, claim paths, proxy assertion settings, config
// references during validation. Changed: grants name `stacks` instead of an organization, scopes
// are Seifert's, problems carry a dotted setting path, `actors` and `canonicalId` rules are new,
// the `errtraq` preset is the `seifert` preset, `aws-verified-access` is new. Removed: the
// `supabase` preset, the deprecated `oidc` setting and unsigned identity headers.
import { ALL_STACKS, SCOPES, type Scope, STACK_NAME } from "./authorization.js";
import {
  type ClaimConditions,
  type ClaimMatch,
  type ClaimPath,
  type ClaimValue,
  MAX_CLAIM_PATH_DEPTH,
  MAX_GRANT_CONDITIONS,
  RESERVED_CLAIM_SEGMENTS,
} from "./claims.js";
import type {
  DeploymentConfig,
  DeploymentValidationIssue,
  EnvRef,
  OutputRef,
  VariableRef,
} from "./deployment-model.js";
import {
  isEnvRef,
  isInfraRef,
  isOutputRef,
  isVariableRef,
} from "./deployment-model.js";
import {
  ACTORS,
  type Actor,
  type ActorRule,
  CANONICAL_ID,
  CANONICAL_ID_PREFIX,
  type CanonicalIdRule,
  EMAIL_NAMESPACE,
  RESERVED_REVIEWER_NAMESPACE,
} from "./principal.js";
import {
  SEIFERT_DEFAULT_AUDIENCE,
  SEIFERT_DEFAULT_MAX_LIFETIME_SEC,
  SEIFERT_ISSUER,
  SEIFERT_MAX_LIFETIME_SEC,
  seifertIssuer,
} from "./seifert-jwt.js";

/** Algorithms a trusted issuer may use: never `none`, never `HS*`. */
export const JWT_ALGORITHMS = ["RS256", "ES256", "PS256"] as const;
export type JwtAlgorithm = (typeof JWT_ALGORITHMS)[number];
/** Algorithms a proxy assertion may use: AWS Verified Access signs with ES384. */
export const PROXY_ALGORITHMS = [...JWT_ALGORITHMS, "ES384"] as const;
export type ProxyAlgorithm = (typeof PROXY_ALGORITHMS)[number];
/** Algorithms a per-`kid` PEM key endpoint (`keyUrl`) serves keys for. */
export const PEM_ALGORITHMS = ["ES256", "ES384"] as const;
const MAX_LIFETIME_SEC = 30 * 24 * 3600;
/**
 * Upper bound of an issuer's `clockSkewSec`. The same number as `MAX_CLOCK_SKEW_SEC` in
 * `packages/http/src/jwt.ts`, which cannot be imported here (`core` does not depend on `http`);
 * the verifier enforces it again.
 */
export const MAX_ISSUER_CLOCK_SKEW_SEC = 300;
export const MAX_ISSUERS = 20;
const MAX_GRANTS = 50;
const MAX_ACTOR_RULES = 50;
/** Plain HTTP is accepted for loopback hosts only (local development and tests). */
function isLoopbackHttp(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  );
}

/** A value that may be a config reference where the deployment file is written. */
export type Refable<T> = T extends OutputRef | EnvRef | VariableRef
  ? T
  : T extends string
    ? T | EnvRef | VariableRef
    : T extends readonly (infer U)[]
      ? Refable<U>[]
      : T extends object
        ? { [K in keyof T]: Refable<T[K]> }
        : T;

export interface GrantSetting extends ClaimConditions {
  /** Exact stack names, or `["*all"]` for every stack. */
  stacks: string[];
  scopes: Scope[];
}
export interface TokenUseSetting {
  claim: string;
  value: string;
}
export type JwksSetting = { keys: Record<string, unknown>[] };
/** Issuer presets: defaults and rules for a family of issuers. */
export const ISSUER_PRESETS = ["github-actions", "gitlab", "seifert"] as const;
export type IssuerPreset = (typeof ISSUER_PRESETS)[number];
/** Issuer of GitHub Actions OIDC tokens (GitHub Enterprise Server uses `https://<host>/_services/token`). */
export const GITHUB_ACTIONS_ISSUER =
  "https://token.actions.githubusercontent.com";
/**
 * The standalone platform's local development issuer (`localIssuer`): a loopback URL that only
 * names it (its keys are inline, from a key file in the state directory). Other platforms refuse it.
 */
export const LOCAL_DEV_ISSUER = "http://localhost/seifert-local-issuer";
/**
 * One trusted JWT issuer: a Bearer JWT is verified against exactly the issuer whose `issuer`
 * equals the token's `iss`, with that issuer's keys and rules and no other's. External OIDC
 * issuers, CI presets and Seifert-signed JWTs are all this shape. A parsed issuer is complete:
 * its preset's defaults (`canonicalId`, `actors`, algorithms, audience) are filled in.
 */
export interface IssuerSettings {
  preset?: IssuerPreset;
  /** Exact `iss`; HTTPS (plain HTTP only for loopback). `seifert:<deployment>` for the seifert preset. */
  issuer: string;
  /** Required value of the audience claim. */
  audience: string;
  /** Claim holding it; `aud` by default (Cognito access tokens: `client_id`). */
  audienceClaim?: string;
  /** Explicit key set URL; absent (with no `jwks`) means OpenID discovery from the issuer. */
  jwksUri?: string;
  /** Inline key set, for functions without egress to the IdP. Required by the seifert preset. */
  jwks?: JwksSetting;
  algorithms?: JwtAlgorithm[];
  /** Insist on a token kind, e.g. `{ claim: "token_use", value: "access" }`. */
  tokenUse?: TokenUseSetting;
  /** Accepted `typ` header values, e.g. `["at+jwt"]`. */
  typ?: string[];
  maxLifetimeSec?: number;
  /**
   * Tolerated clock difference for `exp`, `nbf` and `iat`, in whole seconds from 0 to 300.
   * Absent means 60. Lower values refuse an expired token sooner and tolerate less drift.
   */
  clockSkewSec?: number;
  /** Seconds since the epoch: tokens issued (`iat`) before it are rejected. */
  notBefore?: number;
  /** Claim-to-access rules; matching grants are unioned. */
  grants: GrantSetting[];
  /** Ordered actor rules; the first match wins, none means `unknown`. */
  actors: ActorRule[];
  /** How `canonicalId` is derived from this issuer's claims. */
  canonicalId: CanonicalIdRule;
}
export const PROXY_PRESETS = [
  "aws-alb",
  "aws-verified-access",
  "google-iap",
  "cloudflare-access",
  "pomerium",
  "generic",
  "dev",
] as const;
export type ProxyPreset = (typeof PROXY_PRESETS)[number];
/** Identity asserted by an identity-aware proxy as a signed JWT in a named header (dashboard only). */
export interface ProxySettings {
  preset: ProxyPreset;
  header?: string;
  issuer?: string;
  audience?: string;
  /**
   * The `signer` header field the assertion must carry: the ALB ARN (`aws-alb`), or the Verified
   * Access instance (`aws-verified-access`), compared exactly.
   */
  signer?: string;
  /** Cloudflare Access team name (`<team>.cloudflareaccess.com`). */
  team?: string;
  /** AWS region of the Verified Access instance, when `signer` is not an ARN naming it. */
  region?: string;
  jwksUri?: string;
  jwks?: JwksSetting;
  /** Per-`kid` PEM endpoint with a `{kid}` placeholder (AWS ALB, AWS Verified Access). */
  keyUrl?: string;
  algorithms?: ProxyAlgorithm[];
  tokenUse?: TokenUseSetting;
  typ?: string[];
  maxLifetimeSec?: number;
  /** Treat the proxy-asserted `email` as verified (the proxy only asserts verified accounts). */
  assumeEmailVerified?: boolean;
  grants: GrantSetting[];
  actors: ActorRule[];
  canonicalId: CanonicalIdRule;
  /**
   * Recent authentication for approve, reject, unlock and cancel (S10, ARCHITECTURE.md
   * "Dashboard"); always set after parsing (15 minutes from the `claims` by default).
   */
  recentAuth?: RecentAuthSettings;
  /** A directory resolver that adds claims (groups) before grants and actors are matched (S10). */
  directory?: DirectorySettings;
}
/** Recent authentication: how old the sign-in behind a sensitive action may be. */
export interface RecentAuthSettings {
  /** Seconds (60 to 86400); 900 by default. */
  maxAgeSec: number;
  /**
   * `claims`: the first of `claims` (default `auth_time`, then `iat`) that is a number of seconds
   * since the epoch must be within `maxAgeSec`; an assertion with none fails the action.
   * `proxy-session`: the proxy's own session lifetime is at most `maxAgeSec` (the aws platform
   * sets the ALB's session timeout to it); only for `aws-alb`, whose assertions carry the IdP's
   * user info claims and are re-signed on every request, so neither claim says when the user
   * signed in.
   */
  source: "claims" | "proxy-session";
  claims?: ClaimPath[];
}
export const DEFAULT_RECENT_AUTH_SEC = 900;
/**
 * A directory resolver (ARCHITECTURE.md, "Principals": groups may be missing from proxy
 * assertions). `static`: a fixed map from canonical ID to the values added to `claim` (one
 * top-level claim, `groups` by default). TODO(Later): Google Directory, Okta and Entra Graph
 * resolvers with a short cache, once the identity provider is chosen (an open question).
 */
export interface DirectorySettings {
  type: "static";
  claim: string;
  members: Record<string, string[]>;
}
/** The runtime authentication settings of a deployment. */
export interface AuthSettings {
  issuers: IssuerSettings[];
  proxyAuth?: ProxySettings;
}
type Defaulted = "grants" | "actors" | "canonicalId";
/** What a deployment file may hold for one issuer: presets fill in what is left out. */
export type IssuerSettingsInput = Refable<
  Omit<IssuerSettings, "issuer" | "audience" | "jwks" | Defaulted> & {
    /** Optional for presets that derive it (`github-actions`, `seifert`). */
    issuer?: string;
    /** Optional for the seifert preset (`seifert`). */
    audience?: string;
    grants: GrantSetting[];
    actors?: ActorRule[];
    canonicalId?: CanonicalIdRule;
  }
> & {
  /** Inline key set; the seifert preset takes the signer's (`signerPublicJwks()`). */
  jwks?: JwksSetting | OutputRef | VariableRef;
};
export type ProxySettingsInput = Refable<
  Omit<
    ProxySettings,
    "preset" | "actors" | "canonicalId" | "recentAuth" | "directory"
  > & {
    preset?: ProxyPreset;
    actors?: ActorRule[];
    canonicalId?: CanonicalIdRule;
    recentAuth?: Partial<RecentAuthSettings>;
    directory?: Omit<DirectorySettings, "claim"> & { claim?: string };
  }
>;

/** A problem in the settings, named by its dotted path (`issuers.0.audience`). */
export class AuthSettingsError extends Error {
  constructor(
    readonly path: string,
    readonly detail: string,
  ) {
    super(`${path}: ${detail}`);
    this.name = "AuthSettingsError";
  }
}

const HEADER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;
/** Stands in for a config reference while validating a deployment file. */
export const REFERENCE_PLACEHOLDER = "https://reference.invalid";

function fail(path: string, message: string): never {
  throw new AuthSettingsError(path, message);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function exactKeys(
  value: Record<string, unknown>,
  allowed: string[],
  at: string,
) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(join(at, key), "Unknown setting");
}
function join(at: string, key: string | number): string {
  return at ? `${at}.${key}` : String(key);
}
function str(value: unknown, at: string, max = 2048): string {
  if (typeof value !== "string" || !value || value.length > max)
    fail(at, `Must be a non-empty string of at most ${max} characters`);
  return value;
}
function optionalStr(
  value: unknown,
  at: string,
  max?: number,
): string | undefined {
  return value === undefined ? undefined : str(value, at, max);
}
/** Exact issuer / URL: HTTPS, or HTTP on a loopback host, no credentials or fragment. */
export function checkHttpsUrl(value: string, at: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(at, "Must be a URL");
  }
  if (url.protocol !== "https:" && !isLoopbackHttp(url))
    fail(at, "Must be an HTTPS URL");
  if (url.username || url.password || url.hash || value.endsWith("#"))
    fail(at, "Must not carry credentials or a fragment");
}
function checkIssuer(value: string, at: string): void {
  checkHttpsUrl(value, at);
  // `iss` is matched exactly, so an issuer that does not round-trip would never match.
  if (new URL(value).search) fail(at, "Must not carry a query");
  if (value.includes("*")) fail(at, "Must not contain a wildcard");
}
function algorithmList<T extends string>(
  value: unknown,
  at: string,
  allowed: readonly T[],
): T[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((a) => (allowed as readonly unknown[]).includes(a))
  )
    fail(at, `Must be a non-empty list of ${allowed.join(", ")}`);
  return [...new Set(value as T[])];
}
function tokenUse(value: unknown, at: string): TokenUseSetting | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return fail(at, "Must be an object");
  exactKeys(value, ["claim", "value"], at);
  return {
    claim: str(value.claim, `${at}.claim`, 100),
    value: str(value.value, `${at}.value`, 100),
  };
}
function typList(value: unknown, at: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((t) => typeof t === "string" && t && t.length <= 100)
  )
    fail(at, "Must be a non-empty list of strings");
  return value as string[];
}
function lifetime(
  value: unknown,
  at: string,
  max = MAX_LIFETIME_SEC,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 60 ||
    value > max
  )
    fail(at, `Must be an integer number of seconds from 60 to ${max}`);
  return value;
}
function inlineJwks(value: unknown, at: string): JwksSetting | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    !Array.isArray(value.keys) ||
    value.keys.length === 0 ||
    value.keys.length > 20 ||
    !value.keys.every(isRecord)
  )
    fail(at, "Must be { keys: [...] } with 1 to 20 keys");
  return value as JwksSetting;
}
function claimSegment(value: unknown, at: string): string {
  const seg = str(value, at, 100);
  if (RESERVED_CLAIM_SEGMENTS.includes(seg))
    fail(at, `Must not be the reserved name ${seg}`);
  return seg;
}
function claimPath(value: unknown, at: string): ClaimPath {
  if (typeof value === "string") return claimSegment(value, at);
  if (!Array.isArray(value) || value.length === 0)
    return fail(at, "Must be a claim name or a non-empty list of claim names");
  if (value.length > MAX_CLAIM_PATH_DEPTH)
    fail(at, `Has more than ${MAX_CLAIM_PATH_DEPTH} segments`);
  return value.map((seg, i) => claimSegment(seg, `${at}.${i}`));
}
function claimValue(value: unknown, at: string): ClaimValue {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(at, "Must be a finite number");
    return value;
  }
  if (typeof value === "boolean") return value;
  if (typeof value !== "string" || !value || value.length > 256)
    fail(at, "Must be a string (1 to 256 characters), a number or a boolean");
  if (value.includes("*") || value.includes("?"))
    fail(at, "Must not contain wildcards");
  return value;
}
function claimMatches(value: unknown, at: string): ClaimMatch[] {
  if (!Array.isArray(value) || value.length === 0)
    return fail(at, "Must be a non-empty list");
  if (value.length > MAX_GRANT_CONDITIONS)
    fail(at, `Has more than ${MAX_GRANT_CONDITIONS} entries`);
  return value.map((raw, i): ClaimMatch => {
    const where = `${at}.${i}`;
    if (!isRecord(raw)) return fail(where, "Must be an object");
    exactKeys(raw, ["claim", "value"], where);
    if (raw.claim === undefined || raw.value === undefined)
      fail(where, "Needs both claim and value");
    return {
      claim: claimPath(raw.claim, `${where}.claim`),
      value: claimValue(raw.value, `${where}.value`),
    };
  });
}
/** The conditions of a grant or an actor rule: claim with value, and/or `all`. */
function conditions(raw: Record<string, unknown>, at: string): ClaimConditions {
  if ((raw.claim === undefined) !== (raw.value === undefined))
    fail(at, "claim and value go together");
  if (raw.claim === undefined && raw.all === undefined)
    fail(at, "Needs claim and value, or all");
  return {
    ...(raw.claim !== undefined
      ? {
          claim: claimPath(raw.claim, `${at}.claim`),
          value: claimValue(raw.value, `${at}.value`),
        }
      : {}),
    ...(raw.all !== undefined
      ? { all: claimMatches(raw.all, `${at}.all`) }
      : {}),
  };
}
function stackList(value: unknown, at: string): string[] {
  if (!Array.isArray(value) || value.length === 0)
    return fail(at, 'Must be a non-empty list of stack names or ["*all"]');
  const stacks = value.map((raw, i) => {
    const where = `${at}.${i}`;
    if (raw === ALL_STACKS) return raw;
    const name = str(raw, where, 100);
    if (!STACK_NAME.test(name))
      fail(
        where,
        `Must be an exact stack name or the reserved ${ALL_STACKS} (no wildcards)`,
      );
    return name;
  });
  if (stacks.includes(ALL_STACKS) && stacks.length > 1)
    fail(at, `${ALL_STACKS} already names every stack; list it alone`);
  return [...new Set(stacks)];
}
function grants(value: unknown, at: string): GrantSetting[] {
  if (!Array.isArray(value) || value.length === 0)
    return fail(at, "Must be a non-empty list");
  if (value.length > MAX_GRANTS)
    fail(at, `Has more than ${MAX_GRANTS} entries`);
  return value.map((raw, i): GrantSetting => {
    const where = `${at}.${i}`;
    if (!isRecord(raw)) return fail(where, "Must be an object");
    exactKeys(raw, ["claim", "value", "all", "stacks", "scopes"], where);
    const own = conditions(raw, where);
    const stacks = stackList(raw.stacks, `${where}.stacks`);
    if (
      !Array.isArray(raw.scopes) ||
      raw.scopes.length === 0 ||
      !raw.scopes.every((s) => (SCOPES as readonly unknown[]).includes(s))
    )
      fail(
        `${where}.scopes`,
        `Must be a non-empty subset of ${SCOPES.join(", ")}`,
      );
    return { ...own, stacks, scopes: [...new Set(raw.scopes as Scope[])] };
  });
}
function actorRules(value: unknown, at: string): ActorRule[] {
  if (!Array.isArray(value)) return fail(at, "Must be a list");
  if (value.length > MAX_ACTOR_RULES)
    fail(at, `Has more than ${MAX_ACTOR_RULES} entries`);
  return value.map((raw, i): ActorRule => {
    const where = `${at}.${i}`;
    if (!isRecord(raw)) return fail(where, "Must be an object");
    exactKeys(raw, ["claim", "value", "all", "actor"], where);
    const own = conditions(raw, where);
    if (!(ACTORS as readonly unknown[]).includes(raw.actor))
      fail(`${where}.actor`, `Must be one of ${ACTORS.join(", ")}`);
    return { ...own, actor: raw.actor as Actor };
  });
}
function canonicalIdRule(
  value: unknown,
  at: string,
  allowBareClaim: boolean,
): CanonicalIdRule {
  if (!isRecord(value)) return fail(at, "Must be an object");
  if (value.type === "email") {
    exactKeys(value, ["type", "claim", "verified"], at);
    return {
      type: "email",
      ...(value.claim === undefined
        ? {}
        : { claim: claimPath(value.claim, `${at}.claim`) }),
      ...(value.verified === undefined
        ? {}
        : { verified: claimPath(value.verified, `${at}.verified`) }),
    };
  }
  if (value.type === "claim") {
    exactKeys(value, ["type", "claim", "prefix"], at);
    const claim = claimPath(value.claim, `${at}.claim`);
    if (value.prefix === undefined) {
      if (!allowBareClaim)
        fail(
          `${at}.prefix`,
          "Required: a namespace such as gha:repo/ keeps IDs of different sources apart",
        );
      return { type: "claim", claim };
    }
    const prefix = str(value.prefix, `${at}.prefix`, 100);
    if (!CANONICAL_ID_PREFIX.test(prefix))
      fail(
        `${at}.prefix`,
        "Must be a lowercase namespace and a colon, optionally followed by a fixed path (gha:repo/)",
      );
    if (prefix.startsWith(EMAIL_NAMESPACE))
      fail(
        `${at}.prefix`,
        `${EMAIL_NAMESPACE} is reserved for the email rule ({ type: "email" }), which requires a verified address`,
      );
    if (prefix.startsWith(RESERVED_REVIEWER_NAMESPACE))
      fail(
        `${at}.prefix`,
        `${RESERVED_REVIEWER_NAMESPACE} is reserved for the deployment's managed reviewers: no token may act as one`,
      );
    return { type: "claim", claim, prefix };
  }
  return fail(`${at}.type`, 'Must be "email" or "claim"');
}
function headerName(value: unknown, at: string): string {
  const name = str(value, at, 64).toLowerCase();
  if (!HEADER_NAME.test(name)) fail(at, "Is not a valid header name");
  if (name === "authorization" || name === "cookie")
    fail(at, `Must not be ${name}`);
  return name;
}
/** `clockSkewSec`: an integer from 0 to `MAX_ISSUER_CLOCK_SKEW_SEC`; 0 is valid (no tolerance). */
function clockSkewOf(value: unknown, at: string): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_ISSUER_CLOCK_SKEW_SEC
  )
    fail(
      at,
      `Must be an integer number of seconds from 0 to ${MAX_ISSUER_CLOCK_SKEW_SEC}`,
    );
  return value;
}
/** `notBefore` as seconds since the epoch, from seconds or an ISO 8601 timestamp. */
function notBeforeOf(value: unknown, at: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value > 0)
    return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return fail(at, "Must be seconds since the epoch or an ISO 8601 timestamp");
}

/** Facts about the deployment that issuer presets depend on. */
export interface AuthParseContext {
  /** The deployment's name: the seifert preset's issuer is `seifert:<name>`. */
  deploymentName?: string;
}
/** The default canonical ID rule of an issuer preset; other issuers must configure one. */
function presetCanonicalId(
  preset: IssuerPreset | undefined,
): CanonicalIdRule | undefined {
  switch (preset) {
    case "github-actions":
      // Immutable, unlike the repository name, which can be renamed and taken over.
      return { type: "claim", claim: "repository_id", prefix: "gha:repo/" };
    case "gitlab":
      return { type: "claim", claim: "project_id", prefix: "gitlab:project/" };
    case "seifert":
      // The minting side puts the principal's canonical ID into `sub`.
      return { type: "claim", claim: "sub" };
    default:
      return undefined;
  }
}

/**
 * Validate one issuer and apply its preset's defaults and rules, so the verifier sees a fully
 * resolved shape. Idempotent: a resolved issuer parses to itself.
 */
export function parseIssuerSettings(
  raw: unknown,
  at = "issuers.0",
  context: AuthParseContext = {},
): IssuerSettings {
  if (!isRecord(raw)) return fail(at, "Must be an object");
  exactKeys(
    raw,
    [
      "preset",
      "issuer",
      "audience",
      "audienceClaim",
      "jwksUri",
      "jwks",
      "algorithms",
      "tokenUse",
      "typ",
      "maxLifetimeSec",
      "clockSkewSec",
      "notBefore",
      "grants",
      "actors",
      "canonicalId",
    ],
    at,
  );
  const preset = raw.preset as IssuerPreset | undefined;
  if (preset !== undefined && !ISSUER_PRESETS.includes(preset))
    fail(`${at}.preset`, `Must be one of ${ISSUER_PRESETS.join(", ")}`);
  const seifert = preset === "seifert";
  const ownIssuer =
    context.deploymentName === undefined
      ? undefined
      : seifertIssuer(context.deploymentName);
  const issuer = str(
    raw.issuer ??
      (preset === "github-actions" ? GITHUB_ACTIONS_ISSUER : undefined) ??
      (seifert ? ownIssuer : undefined),
    `${at}.issuer`,
  );
  if (seifert) {
    if (!SEIFERT_ISSUER.test(issuer) && issuer !== REFERENCE_PLACEHOLDER)
      fail(
        `${at}.issuer`,
        "Must look like seifert:<deployment name> for the seifert preset",
      );
    if (ownIssuer !== undefined && issuer !== ownIssuer)
      fail(
        `${at}.issuer`,
        `Must be ${ownIssuer}: the seifert preset trusts this deployment's own tokens only`,
      );
  } else checkIssuer(issuer, `${at}.issuer`);
  const jwksUri = optionalStr(raw.jwksUri, `${at}.jwksUri`);
  if (jwksUri) checkHttpsUrl(jwksUri, `${at}.jwksUri`);
  const jwks = inlineJwks(raw.jwks, `${at}.jwks`);
  if (jwksUri && jwks) fail(at, "Set jwksUri or jwks, not both");
  const audienceClaim = optionalStr(
    raw.audienceClaim,
    `${at}.audienceClaim`,
    100,
  );
  let algs = algorithmList(raw.algorithms, `${at}.algorithms`, JWT_ALGORITHMS);
  const use = tokenUse(raw.tokenUse, `${at}.tokenUse`);
  const typ = typList(raw.typ, `${at}.typ`);
  let maxLifetimeSec = lifetime(
    raw.maxLifetimeSec,
    `${at}.maxLifetimeSec`,
    seifert ? SEIFERT_MAX_LIFETIME_SEC : MAX_LIFETIME_SEC,
  );
  const clockSkewSec = clockSkewOf(raw.clockSkewSec, `${at}.clockSkewSec`);
  const notBefore = notBeforeOf(raw.notBefore, `${at}.notBefore`);
  let audience = optionalStr(raw.audience, `${at}.audience`, 512);
  if (seifert) {
    if (!jwks)
      fail(
        `${at}.jwks`,
        "Required for the seifert preset: the signer's public keys (signerPublicJwks())",
      );
    if (audienceClaim)
      fail(`${at}.audienceClaim`, "Not allowed for the seifert preset");
    if (use) fail(`${at}.tokenUse`, "Not allowed for the seifert preset");
    algs ??= ["ES256"];
    if (algs.some((a) => a !== "ES256"))
      fail(`${at}.algorithms`, 'Must be ["ES256"] for the seifert preset');
    audience ??= SEIFERT_DEFAULT_AUDIENCE;
    maxLifetimeSec ??= SEIFERT_DEFAULT_MAX_LIFETIME_SEC;
  } else {
    if (!audience)
      fail(
        `${at}.audience`,
        preset
          ? `Required for the ${preset} preset: set the audience your CI job requests`
          : "Required: the audience Seifert's tokens are issued for",
      );
    if (preset === "github-actions" || preset === "gitlab") algs ??= ["RS256"];
  }
  const grantList = grants(raw.grants, `${at}.grants`);
  const actors =
    raw.actors === undefined
      ? // A CI token is always a workload; any other issuer states its rules.
        preset === "github-actions" || preset === "gitlab"
        ? [{ claim: "iss", value: issuer, actor: "workload" as const }]
        : []
      : actorRules(raw.actors, `${at}.actors`);
  const canonicalDefault = presetCanonicalId(preset);
  const canonicalId =
    raw.canonicalId === undefined
      ? canonicalDefault
      : canonicalIdRule(raw.canonicalId, `${at}.canonicalId`, seifert);
  if (!canonicalId)
    return fail(
      `${at}.canonicalId`,
      'Required for an issuer without a preset: { type: "email" } or { type: "claim", claim, prefix }',
    );
  return {
    ...(preset ? { preset } : {}),
    issuer,
    audience: str(audience, `${at}.audience`, 512),
    ...(audienceClaim ? { audienceClaim } : {}),
    ...(jwksUri ? { jwksUri } : {}),
    ...(jwks ? { jwks } : {}),
    ...(algs ? { algorithms: algs } : {}),
    ...(use ? { tokenUse: use } : {}),
    ...(typ ? { typ } : {}),
    ...(maxLifetimeSec ? { maxLifetimeSec } : {}),
    ...(clockSkewSec === undefined ? {} : { clockSkewSec }),
    ...(notBefore ? { notBefore } : {}),
    grants: grantList,
    actors,
    canonicalId,
  };
}

/** A load balancer ARN in a commercial region; the `aws-alb` key URL derives from its region. */
const ALB_ARN =
  /^arn:aws:elasticloadbalancing:([a-z0-9-]+):\d{12}:loadbalancer\/app\//;
/** A Verified Access instance ARN; the `aws-verified-access` key URL derives from its region. */
const VERIFIED_ACCESS_INSTANCE_ARN =
  /^arn:aws:ec2:([a-z0-9-]+):\d{12}:verified-access-instance\/vai-[0-9a-f]+$/;
/** The region an `aws-alb` signer ARN names, if it is a commercial-region ALB ARN. */
export function albRegion(signer: string): string | undefined {
  return ALB_ARN.exec(signer)?.[1];
}
/** The region an `aws-verified-access` signer names, if it is an instance ARN. */
export function verifiedAccessRegion(signer: string): string | undefined {
  return VERIFIED_ACCESS_INSTANCE_ARN.exec(signer)?.[1];
}

export function parseProxySettings(
  raw: unknown,
  at = "proxyAuth",
): ProxySettings {
  if (!isRecord(raw)) return fail(at, "Must be an object");
  exactKeys(
    raw,
    [
      "preset",
      "header",
      "issuer",
      "audience",
      "signer",
      "team",
      "region",
      "jwksUri",
      "jwks",
      "keyUrl",
      "algorithms",
      "tokenUse",
      "typ",
      "maxLifetimeSec",
      "assumeEmailVerified",
      "grants",
      "actors",
      "canonicalId",
      "recentAuth",
      "directory",
    ],
    at,
  );
  const preset = (raw.preset ?? "generic") as ProxyPreset;
  if (!PROXY_PRESETS.includes(preset))
    fail(`${at}.preset`, `Must be one of ${PROXY_PRESETS.join(", ")}`);
  const out: Omit<ProxySettings, "actors" | "canonicalId"> = {
    preset,
    grants: grants(raw.grants, `${at}.grants`),
  };
  if (raw.header !== undefined)
    out.header = headerName(raw.header, `${at}.header`);
  if (raw.issuer !== undefined) {
    out.issuer = str(raw.issuer, `${at}.issuer`);
    // Pomerium's issuer is a bare hostname, the others are URLs.
    if (preset !== "pomerium") checkIssuer(out.issuer, `${at}.issuer`);
  }
  if (raw.audience !== undefined)
    out.audience = str(raw.audience, `${at}.audience`, 512);
  if (raw.signer !== undefined)
    out.signer = str(raw.signer, `${at}.signer`, 512);
  if (raw.team !== undefined) {
    out.team = str(raw.team, `${at}.team`, 63);
    if (!/^[a-z0-9-]+$/i.test(out.team) && out.team !== REFERENCE_PLACEHOLDER)
      fail(`${at}.team`, "Must be the Cloudflare team name only");
  }
  if (raw.region !== undefined) {
    if (preset !== "aws-verified-access")
      fail(`${at}.region`, "Only for the aws-verified-access preset");
    out.region = str(raw.region, `${at}.region`, 32);
    if (!AWS_REGION.test(out.region) && out.region !== REFERENCE_PLACEHOLDER)
      fail(`${at}.region`, "Must be an AWS region such as eu-west-1");
  }
  if (raw.jwksUri !== undefined) {
    out.jwksUri = str(raw.jwksUri, `${at}.jwksUri`);
    checkHttpsUrl(out.jwksUri, `${at}.jwksUri`);
  }
  const jwks = inlineJwks(raw.jwks, `${at}.jwks`);
  if (jwks) out.jwks = jwks;
  if (out.jwksUri && out.jwks) fail(at, "Set jwksUri or jwks, not both");
  if (raw.keyUrl !== undefined) {
    out.keyUrl = str(raw.keyUrl, `${at}.keyUrl`);
    if (out.keyUrl !== REFERENCE_PLACEHOLDER) {
      if (!out.keyUrl.includes("{kid}"))
        fail(`${at}.keyUrl`, "Needs a {kid} placeholder");
      checkHttpsUrl(out.keyUrl.replace("{kid}", "kid"), `${at}.keyUrl`);
    }
    if (out.jwks || out.jwksUri)
      fail(at, "Set keyUrl, or jwks / jwksUri, not both");
  }
  const algs = algorithmList(
    raw.algorithms,
    `${at}.algorithms`,
    PROXY_ALGORITHMS,
  );
  if (algs) out.algorithms = algs;
  const use = tokenUse(raw.tokenUse, `${at}.tokenUse`);
  if (use) out.tokenUse = use;
  const typ = typList(raw.typ, `${at}.typ`);
  if (typ) out.typ = typ;
  const life = lifetime(raw.maxLifetimeSec, `${at}.maxLifetimeSec`);
  if (life) out.maxLifetimeSec = life;
  if (raw.assumeEmailVerified !== undefined) {
    if (typeof raw.assumeEmailVerified !== "boolean")
      fail(`${at}.assumeEmailVerified`, "Must be a boolean");
    out.assumeEmailVerified = raw.assumeEmailVerified;
  }
  const aws = preset === "aws-alb" || preset === "aws-verified-access";
  // Keys come from a per-kid PEM endpoint: an explicit keyUrl, or the AWS presets' default.
  const pemKeys =
    out.keyUrl !== undefined ||
    (aws && out.jwks === undefined && out.jwksUri === undefined);
  if (pemKeys)
    for (const alg of out.algorithms ?? [])
      if (!(PEM_ALGORITHMS as readonly string[]).includes(alg))
        fail(
          `${at}.algorithms`,
          `Keys from a per-kid PEM endpoint support ${PEM_ALGORITHMS.join(", ")} only`,
        );
  // Every preset must bind the assertion to this deployment: an audience, or an AWS signer.
  if (aws) {
    if (!out.signer)
      return fail(
        `${at}.signer`,
        preset === "aws-alb"
          ? "Required for aws-alb: the load balancer ARN the assertion's signer field must equal"
          : "Required for aws-verified-access: the Verified Access instance the assertion's signer field must equal",
      );
    // errtraq accepted and ignored it; Seifert refuses a setting it would not check.
    if (preset === "aws-alb" && out.audience !== undefined)
      fail(
        `${at}.audience`,
        "Not checked for aws-alb: ALB assertions carry no aud claim; the signer binds them",
      );
    if (pemKeys && !out.keyUrl && out.signer !== REFERENCE_PLACEHOLDER) {
      if (preset === "aws-alb" && !albRegion(out.signer))
        fail(
          `${at}.keyUrl`,
          "Required when the signer is not a commercial-region ALB ARN",
        );
      if (
        preset === "aws-verified-access" &&
        !out.region &&
        !verifiedAccessRegion(out.signer)
      )
        fail(
          `${at}.region`,
          "Required (or keyUrl) when the signer is not a Verified Access instance ARN",
        );
    }
  } else if (preset === "dev") {
    // The standalone platform's development proxy: it signs assertions with a key it makes at
    // start, so the keys and the audience are its own (the aws platform refuses this preset).
    for (const key of [
      "jwks",
      "jwksUri",
      "keyUrl",
      "issuer",
      "audience",
      "header",
    ] as const)
      if (out[key] !== undefined)
        fail(
          `${at}.${key}`,
          "Not set for the dev preset: the development proxy supplies it",
        );
  } else if (!out.audience)
    fail(
      `${at}.audience`,
      `Required for ${preset}: it binds the assertion to this deployment`,
    );
  if (preset === "aws-verified-access" && out.issuer !== undefined)
    fail(
      `${at}.issuer`,
      "Not checked for aws-verified-access: its iss is a JWT header field, not a claim (https://docs.aws.amazon.com/verified-access/latest/ug/user-claims-passing.html); the signer binds the assertion",
    );
  if (preset === "aws-verified-access" && out.audience !== undefined)
    fail(
      `${at}.audience`,
      "Not checked for aws-verified-access: its assertions carry aud only inside additional_user_context (https://docs.aws.amazon.com/verified-access/latest/ug/user-claims-passing.html); the signer binds them",
    );
  if (preset === "cloudflare-access" && !out.team && !out.issuer)
    fail(`${at}.team`, "Required (or issuer) for cloudflare-access");
  if (preset === "generic") {
    if (!out.header) fail(`${at}.header`, "Required for the generic preset");
    if (!out.jwks && !out.jwksUri && !out.keyUrl && !out.issuer)
      fail(at, "The generic preset needs jwks, jwksUri, keyUrl or an issuer");
  }
  // Presets whose proxies assert only verified addresses join the CLI by email by default.
  const emailDefault =
    preset === "google-iap" ||
    preset === "cloudflare-access" ||
    preset === "pomerium" ||
    preset === "dev";
  const canonicalId =
    raw.canonicalId === undefined
      ? emailDefault
        ? ({ type: "email" } as const)
        : undefined
      : canonicalIdRule(raw.canonicalId, `${at}.canonicalId`, false);
  if (!canonicalId)
    return fail(
      `${at}.canonicalId`,
      `Required for ${preset}: { type: "email" } (to match the CLI's email rule) or { type: "claim", claim, prefix }`,
    );
  const directory =
    raw.directory === undefined
      ? undefined
      : directorySettings(raw.directory, `${at}.directory`);
  return {
    ...out,
    actors:
      raw.actors === undefined ? [] : actorRules(raw.actors, `${at}.actors`),
    canonicalId,
    recentAuth: recentAuthSettings(raw.recentAuth, `${at}.recentAuth`, preset),
    ...(directory ? { directory } : {}),
  };
}

function recentAuthSettings(
  raw: unknown,
  at: string,
  preset: ProxyPreset,
): RecentAuthSettings {
  if (raw === undefined)
    return { maxAgeSec: DEFAULT_RECENT_AUTH_SEC, source: "claims" };
  if (!isRecord(raw)) return fail(at, "Must be an object");
  exactKeys(raw, ["maxAgeSec", "source", "claims"], at);
  let maxAgeSec = DEFAULT_RECENT_AUTH_SEC;
  if (raw.maxAgeSec !== undefined) {
    if (
      typeof raw.maxAgeSec !== "number" ||
      !Number.isInteger(raw.maxAgeSec) ||
      raw.maxAgeSec < 60 ||
      raw.maxAgeSec > 86_400
    )
      fail(
        `${at}.maxAgeSec`,
        "Must be an integer number of seconds from 60 to 86400",
      );
    maxAgeSec = raw.maxAgeSec;
  }
  const source = raw.source ?? "claims";
  if (source !== "claims" && source !== "proxy-session")
    return fail(`${at}.source`, "Must be claims or proxy-session");
  if (source === "proxy-session") {
    if (preset !== "aws-alb")
      fail(
        `${at}.source`,
        "proxy-session is for aws-alb only: the platform bounds the load balancer's session by maxAgeSec",
      );
    if (raw.claims !== undefined)
      fail(`${at}.claims`, "Only with source: claims");
    return { maxAgeSec, source };
  }
  if (raw.claims === undefined) return { maxAgeSec, source };
  if (
    !Array.isArray(raw.claims) ||
    raw.claims.length === 0 ||
    raw.claims.length > 4
  )
    fail(`${at}.claims`, "Must be a list of 1 to 4 claim paths");
  return {
    maxAgeSec,
    source,
    claims: (raw.claims as unknown[]).map((claim, i) =>
      claimPath(claim, `${at}.claims.${i}`),
    ),
  };
}

const MAX_DIRECTORY_MEMBERS = 200;
function directorySettings(raw: unknown, at: string): DirectorySettings {
  if (!isRecord(raw)) return fail(at, "Must be an object");
  exactKeys(raw, ["type", "claim", "members"], at);
  if (raw.type !== "static")
    fail(
      `${at}.type`,
      "Must be static: directory adapters (Google Directory, Okta, Entra Graph) are not built yet",
    );
  const claim =
    raw.claim === undefined ? "groups" : claimSegment(raw.claim, `${at}.claim`);
  if (!isRecord(raw.members)) return fail(`${at}.members`, "Must be an object");
  const entries = Object.entries(raw.members);
  if (entries.length > MAX_DIRECTORY_MEMBERS)
    fail(
      `${at}.members`,
      `Must list at most ${MAX_DIRECTORY_MEMBERS} principals`,
    );
  const members: Record<string, string[]> = Object.create(null);
  for (const [id, values] of entries) {
    const path = `${at}.members.${id}`;
    if (!CANONICAL_ID.test(id) || RESERVED_CLAIM_SEGMENTS.includes(id))
      fail(path, "Must be a canonical ID (email:<address>, <namespace>:<id>)");
    if (
      !Array.isArray(values) ||
      values.length > 50 ||
      !values.every(
        (v) => typeof v === "string" && v.length > 0 && v.length <= 256,
      )
    )
      fail(path, "Must be a list of at most 50 non-empty strings");
    members[id] = [...new Set(values as string[])];
  }
  return { type: "static", claim, members: { ...members } };
}

/**
 * Validate the whole settings object; throws an `AuthSettingsError` naming the setting's path and
 * no secret values. Issuers must be distinct.
 */
export function parseAuthSettings(
  raw: unknown,
  context: AuthParseContext = {},
): AuthSettings {
  if (!isRecord(raw))
    return fail("", "Authentication settings must be an object");
  exactKeys(raw, ["issuers", "proxyAuth"], "");
  const list = raw.issuers ?? [];
  if (!Array.isArray(list) || list.length > MAX_ISSUERS)
    fail("issuers", `Must be a list of at most ${MAX_ISSUERS} issuers`);
  const issuers = (list as unknown[]).map((item, i) =>
    parseIssuerSettings(item, `issuers.${i}`, context),
  );
  const seen = new Map<string, number>();
  issuers.forEach(({ issuer }, i) => {
    // Config references validate as one shared placeholder; only real strings can collide.
    if (issuer === REFERENCE_PLACEHOLDER) return;
    const first = seen.get(issuer);
    if (first !== undefined)
      fail(
        `issuers.${i}.issuer`,
        `Issuers must be distinct: ${issuer} is also issuers.${first}`,
      );
    seen.set(issuer, i);
  });
  return {
    issuers,
    ...(raw.proxyAuth === undefined
      ? {}
      : { proxyAuth: parseProxySettings(raw.proxyAuth) }),
  };
}

/** A realistic P-256 key standing in for a key set held in a reference while validating. */
const PLACEHOLDER_JWKS: JwksSetting = {
  keys: [
    {
      kty: "EC",
      crv: "P-256",
      alg: "ES256",
      use: "sig",
      kid: "0123456789abcdef",
      x: "A".repeat(43),
      y: "A".repeat(43),
    },
  ],
};
/** Replace config references with placeholders (a key set reference with a placeholder key set). */
export function withoutReferences(raw: unknown): unknown {
  const walk = (v: unknown, path: string): unknown => {
    if (isInfraRef(v))
      return /(?:^|\.)jwks$/.test(path)
        ? PLACEHOLDER_JWKS
        : REFERENCE_PLACEHOLDER;
    if (Array.isArray(v)) return v.map((x, i) => walk(x, join(path, i)));
    if (isRecord(v))
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, walk(x, join(path, k))]),
      );
    return v;
  };
  return walk(raw, "");
}

/** The authentication settings of a deployment config, as the parser takes them. */
export function rawAuthSettings(config: {
  issuers?: unknown;
  proxyAuth?: unknown;
}): Record<string, unknown> {
  return {
    ...(config.issuers === undefined ? {} : { issuers: config.issuers }),
    ...(config.proxyAuth === undefined ? {} : { proxyAuth: config.proxyAuth }),
  };
}

/**
 * Deployment-time validation of `issuers` and `proxyAuth`: config references must resolve (a
 * declared variable, a runtime environment value, or for a seifert issuer's `jwks` the signer's
 * public key set), and the settings must parse with references replaced by placeholders.
 * The platforms deliver the settings to their entry points (aws: `SEIFERT_ISSUERS` and
 * `SEIFERT_PROXY_AUTH` with the environment size budget); `inspect` refuses an `api` role without
 * issuers and a `dashboard` role without `proxyAuth`.
 */
export function authSettingsIssues(
  deployment: Pick<DeploymentConfig, "name" | "variables" | "signer"> & {
    issuers?: unknown;
    proxyAuth?: unknown;
  },
): DeploymentValidationIssue[] {
  const raw = rawAuthSettings(deployment);
  if (Object.keys(raw).length === 0) return [];
  const issues: DeploymentValidationIssue[] = [];
  const check = (value: unknown, path: string): void => {
    if (isVariableRef(value)) {
      if (
        !deployment.variables ||
        !Object.hasOwn(deployment.variables, value.name)
      )
        issues.push({ path, message: `Unknown variable ${value.name}` });
      return;
    }
    if (isEnvRef(value)) {
      if (value.phase !== "runtime")
        issues.push({
          path,
          message:
            "Authentication settings take runtime environment references only",
        });
      return;
    }
    if (isOutputRef(value)) {
      const signerJwks =
        /^issuers\.\d+\.jwks$/.test(path) &&
        value.selection === "signer" &&
        value.name === "public_jwks" &&
        !value.path?.length;
      if (!signerJwks)
        issues.push({
          path,
          message:
            "Only an issuer's jwks may reference a module output, and only signerPublicJwks()",
        });
      else if (!deployment.signer)
        issues.push({
          path,
          message: "signerPublicJwks() needs the deployment's signer selection",
        });
      return;
    }
    if (isInfraRef(value)) {
      issues.push({
        path,
        message: "Unsupported reference in authentication settings",
      });
      return;
    }
    if (Array.isArray(value)) {
      for (const [i, x] of value.entries()) check(x, join(path, i));
    } else if (isRecord(value))
      for (const [k, x] of Object.entries(value)) check(x, join(path, k));
  };
  check(raw, "");
  if (issues.length) return issues;
  try {
    parseAuthSettings(withoutReferences(raw), {
      deploymentName: deployment.name,
    });
  } catch (error) {
    if (error instanceof AuthSettingsError)
      return [{ path: error.path, message: error.detail }];
    throw error;
  }
  return [];
}
