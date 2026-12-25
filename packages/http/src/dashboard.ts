/**
 * The dashboard BFF (ARCHITECTURE.md, "Dashboard"): the `dashboard` role's Hono app. It is the
 * API app (`createApiApp` with `entry: "dashboard"`, the same core services, handlers and
 * schemas) mounted under `/api`, behind the dashboard entry point's authenticator (proxy
 * assertions only, never Bearer tokens), plus the SPA's built assets served from the function's
 * own bundle, so nothing is reachable without passing the proxy.
 *
 * - Every response carries a strict Content Security Policy (`default-src 'none'`, scripts,
 *   styles, images and fetches from the same origin only, no inline script, `frame-ancestors
 *   'none'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and no CORS
 *   headers at all (credentialed CORS is never enabled).
 * - Writes need `X-Seifert-Csrf: 1` and a JSON body; approve, reject, unlock and cancel need a
 *   recent sign-in (`proxyAuth.recentAuth`), both enforced by the API app's dashboard entry.
 * - Assets: `GET /assets/<file>` from the bundle; every other `GET` that is not `/api/...` is the
 *   SPA's `index.html` (client-side routes). The shell is served only to an authenticated
 *   principal, so the proxy's sign-in protects even the static files.
 */
import { type Context, Hono } from "hono";
import { type ApiOptions, createApiApp } from "./api.js";
import type { AuthenticateContext, AuthResult } from "./auth.js";

/** The SPA's built files, by path relative to the build's root (`index.html`, `assets/...`). */
export interface DashboardAssets {
  get(path: string): Promise<{ body: Uint8Array; contentType: string } | null>;
}

export interface DashboardOptions
  extends Omit<ApiOptions, "authenticate" | "entry"> {
  /** The dashboard entry point's authenticator (`createAuthenticator({ entry: "dashboard" })`). */
  authenticate: (
    request: Request,
    context?: AuthenticateContext,
  ) => Promise<AuthResult>;
  /** Per-request facts the platform knows (whether the request came through the proxy). */
  context?: (request: Request) => AuthenticateContext;
  assets: DashboardAssets;
}

/** The policy every response carries. No third-party origin, no inline script. */
export const DASHBOARD_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": DASHBOARD_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const ASSET_PATH = /^\/assets\/[A-Za-z0-9._-]{1,128}$/;

export function createDashboardApp(options: DashboardOptions): Hono {
  const { assets, context, authenticate } = options;
  const authenticateRequest = (request: Request) =>
    authenticate(request, context?.(request) ?? {});
  const api = createApiApp({
    ...options,
    entry: "dashboard",
    authenticate: authenticateRequest,
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      c.res.headers.set(name, value);
    // Answers under /api the API app did not produce (its fallbacks here) are not cached either.
    if (
      new URL(c.req.url).pathname.startsWith("/api/") &&
      !c.res.headers.has("cache-control")
    )
      c.res.headers.set("cache-control", "no-store");
    // Never any CORS: the dashboard is same-origin only.
    for (const name of [
      "access-control-allow-origin",
      "access-control-allow-credentials",
    ])
      c.res.headers.delete(name);
  });
  app.route("/api", api);

  async function asset(c: Context, path: string, cache: string) {
    const file = await assets.get(path);
    if (!file) return c.text("not found", 404);
    return new Response(file.body as BodyInit, {
      status: 200,
      headers: { "content-type": file.contentType, "cache-control": cache },
    });
  }
  app.get("*", async (c) => {
    const path = new URL(c.req.url).pathname;
    if (path.startsWith("/api/"))
      return c.json(
        { error: { code: "not-found", message: "no such route" } },
        404,
      );
    const result = await authenticateRequest(c.req.raw);
    if (!result.ok)
      return c.text(
        result.status === 401
          ? "Sign in through the identity-aware proxy to use the dashboard."
          : "No access is granted to this identity.",
        result.status,
      );
    // Hashed file names: immutable. The shell: never cached, so a new build is picked up.
    if (ASSET_PATH.test(path))
      return asset(c, path.slice(1), "private, max-age=31536000, immutable");
    if (/\.[A-Za-z0-9]+$/.test(path)) return c.text("not found", 404);
    return asset(c, "index.html", "no-store");
  });
  app.all("*", (c) =>
    c.json({ error: { code: "not-found", message: "no such route" } }, 404),
  );
  return app;
}

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  ico: "image/x-icon",
  woff2: "font/woff2",
  json: "application/json",
  txt: "text/plain; charset=utf-8",
};
/** The content type of a built file by its extension. */
export function assetContentType(path: string): string {
  return TYPES[path.split(".").pop() ?? ""] ?? "application/octet-stream";
}
