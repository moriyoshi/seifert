// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/http/src/auth.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// Kept: issuer selection by exact `iss`, `notBefore`, the class-only failure logging, the fixed
// 401 answers, the proxy-first precedence and the CSRF check. Changed: two entry points (the API
// refuses proxy assertions, the dashboard refuses Bearer tokens), principals carry a canonical ID
// and an actor type, grants resolve to per-stack access, Seifert-signed JWTs carry a fixed claim
// set and take their grants from the issuer like any other. Removed: organizations, unsigned
// identity headers, display names.
import {
  type ActorRule,
  type AuthSettings,
  accessFor,
  actorOf,
  type CanonicalIdRule,
  canonicalIdOf,
  claimAt,
  type DirectoryResolver,
  type GrantSetting,
  type IssuerSettings,
  type Logger,
  mergeResolvedClaims,
  type Principal,
  type ProxySettings,
  type RecentAuthSettings,
  type StackAccess,
  seifertTokenClaimsSchema,
  staticDirectory,
} from "@moriyoshi/seifert-core";
import {
  PRESET_ASSERTION_HEADERS,
  type ResolvedSignedProxy,
  resolveSignedProxy,
} from "./identity-proxy.js";
import {
  AuthError,
  type Claims,
  type FetchLike,
  JwksKeySource,
  type KeySource,
  looksLikeJwt,
  PemKidKeySource,
  unverifiedIssuer,
  verifyJwt,
} from "./jwt.js";

/** The two entry points: the API takes Bearer JWTs only, the dashboard proxy assertions only. */
export type EntryPoint = "api" | "dashboard";
/** A verified principal and what its matching grants allow. */
export interface Authentication {
  principal: Principal;
  access: StackAccess[];
}
export type AuthResult =
  | ({ ok: true } & Authentication)
  | { ok: false; status: 401 | 403; detail: string };

const DENIED = { ok: false, status: 401, detail: "Invalid token" } as const;
const REQUIRED = {
  ok: false,
  status: 401,
  detail: "Authentication required",
} as const;
const BEARER_REFUSED = {
  ok: false,
  status: 401,
  detail: "Bearer tokens are not accepted here",
} as const;
const PROXY_REFUSED = {
  ok: false,
  status: 401,
  detail: "Proxy assertions are not accepted here",
} as const;
const NO_GRANT = {
  ok: false,
  status: 403,
  detail: "No access is granted to this identity",
} as const;
/** `Principal.issuer` of a proxy-asserted principal. */
export const PROXY_ISSUER_PREFIX = "proxy:";

export interface AuthenticatorOptions {
  entry: EntryPoint;
  settings: AuthSettings;
  /** Seconds since the epoch. */
  now: () => number;
  fetch?: FetchLike;
  logger?: Pick<Logger, "error">;
  /**
   * Adds claims (groups) before grants and actors are matched. Default: the proxy's configured
   * `directory` for proxy principals, none otherwise.
   */
  directory?: DirectoryResolver;
}
/** Per-request facts the platform knows and a client cannot set. */
export interface AuthenticateContext {
  /**
   * Whether the request reached the dashboard through the identity-aware proxy. `false` means the
   * assertion header is not read at all, so a genuine assertion replayed to an address that
   * bypasses the proxy authenticates nobody. Default `true`: platforms where the proxy is the only
   * way in need not set it. Ignored by the API entry point.
   */
  proxyTrusted?: boolean;
}
/** Where a verified credential came from, and the rules that turn its claims into a principal. */
interface VerifiedSource {
  kind: Principal["kind"];
  issuer: string;
  claims: Claims;
  emailTrusted: boolean;
  grants: readonly GrantSetting[];
  actors: readonly ActorRule[];
  canonicalId: CanonicalIdRule;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** The principal of verified claims, or an `AuthError` when a required claim is missing. */
async function authenticationOf(
  source: VerifiedSource,
  directory: DirectoryResolver | undefined,
): Promise<Authentication> {
  const { emailTrusted } = source;
  let claims: Claims = source.claims;
  const canonicalId = canonicalIdOf(source.canonicalId, claims, emailTrusted);
  if (canonicalId === undefined)
    throw new AuthError("canonical ID claims missing");
  const sub = claims.sub;
  if (source.kind !== "proxy" && (typeof sub !== "string" || !sub))
    throw new AuthError("missing sub");
  // The directory resolver adds claims (groups) before grants and actors are matched, and the
  // principal names what it added, so the audit trail tells resolved claims from asserted ones.
  let resolvedClaims: string[] = [];
  if (directory) {
    const merged = mergeResolvedClaims(
      claims,
      await directory.resolve({ canonicalId, claims }),
    );
    claims = merged.claims as Claims;
    resolvedClaims = merged.resolved;
  }
  return {
    principal: {
      kind: source.kind,
      issuer: source.issuer,
      subject: typeof sub === "string" && sub ? sub : canonicalId,
      canonicalId,
      actor: actorOf(source.actors, claims, emailTrusted),
      claims: deepFreeze(structuredClone(claims)),
      ...(resolvedClaims.length
        ? { resolvedClaims: Object.freeze(resolvedClaims) }
        : {}),
    },
    access: accessFor(source.grants, claims, emailTrusted),
  };
}

/** Builds the per-request authenticator of one entry point. */
export function createAuthenticator(options: AuthenticatorOptions) {
  const { entry, now, settings } = options;
  const onFetchFailure = (cls: string) =>
    options.logger?.error("Identity key fetch failed", { class: cls });
  const common = {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    now,
    onFetchFailure,
  };

  const proxyDirectory =
    options.directory ??
    (settings.proxyAuth?.directory
      ? staticDirectory(settings.proxyAuth.directory)
      : undefined);
  async function guarded(
    verify: () => Promise<VerifiedSource>,
  ): Promise<AuthResult> {
    let authentication: Authentication;
    try {
      const source = await verify();
      authentication = await authenticationOf(
        source,
        source.kind === "proxy" ? proxyDirectory : options.directory,
      );
    } catch (error) {
      // Class only; never the token, the claims or the reason text a client could probe.
      if (error instanceof AuthError && error.kind === "unavailable")
        onFetchFailure("unavailable");
      return DENIED;
    }
    if (authentication.access.length === 0) return NO_GRANT;
    return { ok: true, ...authentication };
  }

  if (entry === "dashboard") {
    const proxy = settings.proxyAuth;
    if (!proxy)
      throw new Error(
        "The dashboard entry point needs proxyAuth: it never accepts Bearer tokens",
      );
    return dashboardAuthenticator(
      proxy,
      resolveSignedProxy(proxy),
      common,
      guarded,
    );
  }

  // One entry per issuer, keyed by the exact `iss`; a token is only ever tried against its own.
  const issuers = new Map<
    string,
    { issuer: IssuerSettings; keys: KeySource }
  >();
  for (const issuer of settings.issuers) {
    if (issuers.has(issuer.issuer))
      throw new Error(`Duplicate issuer ${issuer.issuer}`);
    issuers.set(issuer.issuer, {
      issuer,
      keys: new JwksKeySource({
        ...common,
        // A Seifert issuer string is a label, never a discovery URL.
        ...(issuer.preset === "seifert" ? {} : { issuer: issuer.issuer }),
        ...(issuer.jwks ? { jwks: issuer.jwks } : {}),
        ...(issuer.jwksUri ? { jwksUri: issuer.jwksUri } : {}),
      }),
    });
  }
  // Every header a proxy may assert identity in: the presets' and the configured one.
  const assertionHeaders = [
    ...new Set([
      ...Object.values(PRESET_ASSERTION_HEADERS),
      ...(settings.proxyAuth?.header ? [settings.proxyAuth.header] : []),
    ]),
  ];

  return async function authenticate(
    request: Request,
    _context: AuthenticateContext = {},
  ): Promise<AuthResult> {
    // The API is reached without the proxy, so an assertion here is forged or misrouted.
    if (assertionHeaders.some((name) => request.headers.has(name)))
      return PROXY_REFUSED;
    const bearer = request.headers
      .get("authorization")
      ?.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!bearer) return REQUIRED;
    if (!looksLikeJwt(bearer)) return DENIED;
    // Verified by the issuer the token names and by no other; an unknown `iss` is a 401.
    const iss = unverifiedIssuer(bearer);
    const entry = iss === undefined ? undefined : issuers.get(iss);
    if (!entry) return DENIED;
    const { issuer, keys } = entry;
    const isSeifert = issuer.preset === "seifert";
    return guarded(async () => {
      const verified = await verifyJwt(bearer, keys, {
        algorithms: issuer.algorithms ?? ["RS256", "ES256"],
        issuer: issuer.issuer,
        audience: issuer.audience,
        ...(issuer.audienceClaim
          ? { audienceClaim: issuer.audienceClaim }
          : {}),
        ...(issuer.tokenUse ? { tokenUse: issuer.tokenUse } : {}),
        ...(issuer.typ ? { typ: issuer.typ } : {}),
        ...(issuer.maxLifetimeSec
          ? { maxLifetimeSec: issuer.maxLifetimeSec }
          : {}),
        ...(issuer.clockSkewSec === undefined
          ? {}
          : { clockSkewSec: issuer.clockSkewSec }),
        now,
      });
      // A Seifert token carries exactly the claims Seifert mints, `iat` and `jti` included.
      if (
        isSeifert &&
        !seifertTokenClaimsSchema.safeParse(verified.claims).success
      )
        throw new AuthError("not a Seifert claim set");
      // `notBefore` revokes everything issued earlier.
      const iat = verified.claims.iat;
      if (issuer.notBefore !== undefined) {
        if (typeof iat !== "number") throw new AuthError("iat required");
        if (iat < issuer.notBefore)
          throw new AuthError("issued before notBefore");
      }
      return {
        kind: isSeifert ? "seifert" : "oidc",
        issuer: issuer.issuer,
        claims: verified.claims,
        emailTrusted: false,
        grants: issuer.grants,
        actors: issuer.actors,
        canonicalId: issuer.canonicalId,
      };
    });
  };
}

function dashboardAuthenticator(
  proxy: ProxySettings,
  resolved: ResolvedSignedProxy,
  common: {
    fetch?: FetchLike;
    now: () => number;
    onFetchFailure: (cls: string) => void;
  },
  guarded: (verify: () => Promise<VerifiedSource>) => Promise<AuthResult>,
) {
  const keys: KeySource =
    resolved.keys.type === "pem"
      ? new PemKidKeySource({
          ...common,
          urlTemplate: resolved.keys.urlTemplate,
        })
      : new JwksKeySource({
          ...common,
          ...(resolved.keys.issuer ? { issuer: resolved.keys.issuer } : {}),
          ...(resolved.keys.jwks ? { jwks: resolved.keys.jwks } : {}),
          ...(resolved.keys.jwksUri ? { jwksUri: resolved.keys.jwksUri } : {}),
        });
  return async function authenticate(
    request: Request,
    context: AuthenticateContext = {},
  ): Promise<AuthResult> {
    // A request that did not pass through the proxy has no credential the dashboard accepts.
    if (context.proxyTrusted === false) return REQUIRED;
    const assertion = request.headers.get(resolved.header);
    // 1. The proxy assertion; a failed assertion is final.
    const result =
      assertion === null
        ? undefined
        : await guarded(async () => {
            const verified = await verifyJwt(assertion, keys, {
              ...resolved.rules,
              now: common.now,
            });
            return {
              kind: "proxy",
              issuer: `${PROXY_ISSUER_PREFIX}${resolved.preset}`,
              claims: verified.claims,
              emailTrusted: resolved.assumeEmailVerified,
              grants: proxy.grants,
              actors: proxy.actors,
              canonicalId: proxy.canonicalId,
            };
          });
    if (result && !result.ok) return result;
    // 2. The dashboard never accepts a Bearer token, not even beside a valid assertion.
    if (request.headers.has("authorization")) return BEARER_REFUSED;
    return result ?? REQUIRED;
  };
}

/** The header proxy-authenticated writes must carry (`X-Seifert-Csrf: 1`); a cross-site form cannot set it. */
export const CSRF_HEADER = "x-seifert-csrf";
const WRITE_METHODS = ["PUT", "POST", "PATCH", "DELETE"];
/** Whether a principal's writes need the CSRF check: proxy (cookie-borne) credentials do. */
export function csrfRequired(principal: Pick<Principal, "kind">): boolean {
  return principal.kind === "proxy";
}
/**
 * Writes by a proxy-authenticated principal need the CSRF header and a JSON body type. Approve,
 * reject, unlock and cancel also need recent authentication (`recentAuthIssue`).
 */
export function csrfAllowed(request: Request): boolean {
  if (!WRITE_METHODS.includes(request.method)) return true;
  if (request.headers.get(CSRF_HEADER) !== "1") return false;
  const hasBody =
    request.body !== null ||
    request.headers.has("transfer-encoding") ||
    (request.headers.get("content-length") ?? "0") !== "0";
  if (!hasBody) return true;
  return /^application\/(?:[a-z0-9.+-]+\+)?json\s*(?:;|$)/i.test(
    request.headers.get("content-type") ?? "",
  );
}

/** The actions that need a recent sign-in (ARCHITECTURE.md, "Dashboard", "Security"). */
export type SensitiveAction = "approve" | "reject" | "unlock" | "cancel";
const DEFAULT_RECENT_AUTH_CLAIMS = ["auth_time", "iat"] as const;

/**
 * Why a principal's sign-in is not recent enough for a sensitive action, or undefined when it is.
 * With `source: claims` the first configured claim that is a number (seconds since the epoch;
 * `auth_time`, else `iat` by default) must be at most `maxAgeSec` old (and not in the future
 * beyond 60 s of skew); none is a refusal (fail closed). With `proxy-session` the proxy's session
 * lifetime is the bound (the platform configures it), so nothing is read from the assertion.
 * TODO(Later): WebAuthn confirmation for destructive tiers (optional in ARCHITECTURE.md).
 */
export function recentAuthIssue(
  principal: Pick<Principal, "claims">,
  rule: RecentAuthSettings,
  nowSec: number,
): string | undefined {
  if (rule.source === "proxy-session") return undefined;
  for (const path of rule.claims ?? DEFAULT_RECENT_AUTH_CLAIMS) {
    const value = claimAt(principal.claims, path);
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (value > nowSec + 60)
      return `the sign-in time (${Array.isArray(path) ? path.join(".") : path}) is in the future`;
    const age = nowSec - value;
    if (age > rule.maxAgeSec)
      return `signed in ${Math.floor(age / 60)} minutes ago; this action needs a sign-in within the last ${Math.floor(rule.maxAgeSec / 60)} minutes`;
    return undefined;
  }
  return "the identity assertion carries no sign-in time (auth_time or iat); this action needs a recent sign-in";
}
