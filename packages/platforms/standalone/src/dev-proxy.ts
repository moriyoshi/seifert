/**
 * The standalone platform's development proxy (S10): it stands in for an identity-aware proxy in
 * front of the dashboard on a loopback port, for the `dev` preset only. `/_dev/login` lists the
 * configured users and signs one in (a cookie with the user's name and the sign-in time); every
 * other request gets a freshly signed assertion (`x-seifert-dev-assertion`, ES256, a key made at
 * start, `auth_time` the sign-in time) and goes to the dashboard. An assertion a client sends is
 * dropped first, so only the proxy asserts. The aws platform refuses the `dev` preset.
 */
import type { JsonValue } from "@moriyoshi/seifert-core";
import {
  DEV_PROXY_AUDIENCE,
  DEV_PROXY_ISSUER,
  PRESET_ASSERTION_HEADERS,
} from "@moriyoshi/seifert-http";
import type { FetchHandler } from "./serve.js";

export interface DevProxy {
  /** The public key set the dashboard verifies with (`proxyAuth.jwks`). */
  jwks: { keys: JsonWebKey[] };
  /** The dashboard behind the proxy. */
  handler(dashboard: FetchHandler): FetchHandler;
}

const COOKIE = "seifert-dev-session";
const HEADER = PRESET_ASSERTION_HEADERS.dev;
const USER = /^[A-Za-z0-9._-]{1,64}$/;
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ] as string,
  );

export async function createDevProxy(options: {
  /** The users one can sign in as, with the claims each asserts. */
  users: Readonly<Record<string, Record<string, JsonValue>>>;
  /** Seconds since the epoch. */
  now: () => number;
  /**
   * Development pages the proxy serves itself for a signed-in user (the chat room): `null` lets
   * the request through to the dashboard. Without a session such a page redirects to sign-in.
   */
  pages?: (request: Request, user: string) => Promise<Response | null>;
}): Promise<DevProxy> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const kid = b64url(crypto.getRandomValues(new Uint8Array(8)));
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = {
    kty: publicJwk.kty,
    crv: publicJwk.crv,
    x: publicJwk.x,
    y: publicJwk.y,
    kid,
    alg: "ES256",
    use: "sig",
  } as JsonWebKey;
  const enc = (value: unknown) =>
    b64url(new TextEncoder().encode(JSON.stringify(value)));
  async function assertion(user: string, signedInAt: number) {
    const now = options.now();
    const input = `${enc({ alg: "ES256", kid, typ: "JWT" })}.${enc({
      ...options.users[user],
      iss: DEV_PROXY_ISSUER,
      aud: DEV_PROXY_AUDIENCE,
      sub: user,
      iat: now,
      exp: now + 120,
      auth_time: signedInAt,
    })}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      new TextEncoder().encode(input),
    );
    return `${input}.${b64url(new Uint8Array(signature))}`;
  }
  function session(request: Request): { user: string; at: number } | null {
    for (const part of (request.headers.get("cookie") ?? "").split(/;\s*/)) {
      const [name, value] = part.split("=");
      if (name !== COOKIE || !value) continue;
      const [user, at] = decodeURIComponent(value).split(":");
      if (user && USER.test(user) && Object.hasOwn(options.users, user))
        return { user, at: Number(at) || 0 };
    }
    return null;
  }
  return {
    jwks: { keys: [jwk] },
    handler(dashboard) {
      return async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/_dev/login") {
          const user = url.searchParams.get("user");
          if (user && USER.test(user) && Object.hasOwn(options.users, user))
            return new Response(null, {
              status: 303,
              headers: {
                location: "/",
                "set-cookie": `${COOKIE}=${encodeURIComponent(`${user}:${options.now()}`)}; Path=/; HttpOnly; SameSite=Strict`,
              },
            });
          const links = Object.keys(options.users)
            .map(
              (name) =>
                `<li><a href="/_dev/login?user=${encodeURIComponent(name)}">${escapeHtml(name)}</a></li>`,
            )
            .join("");
          return new Response(
            `<!doctype html><title>Seifert development sign-in</title><h1>Sign in as</h1><ul>${links}</ul>`,
            {
              headers: {
                "content-type": "text/html; charset=utf-8",
                "content-security-policy": "default-src 'none'",
              },
            },
          );
        }
        if (url.pathname === "/_dev/logout")
          return new Response(null, {
            status: 303,
            headers: {
              location: "/_dev/login",
              "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`,
            },
          });
        const signedIn = session(request);
        if (options.pages && url.pathname.startsWith("/_dev/")) {
          if (!signedIn)
            return new Response(null, {
              status: 303,
              headers: { location: "/_dev/login" },
            });
          const page = await options.pages(request, signedIn.user);
          if (page) return page;
        }
        const headers = new Headers(request.headers);
        headers.delete(HEADER);
        if (signedIn)
          headers.set(HEADER, await assertion(signedIn.user, signedIn.at));
        const body =
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await request.arrayBuffer();
        const forwarded = new Request(request.url, {
          method: request.method,
          headers,
          ...(body === undefined ? {} : { body }),
        });
        const response = await dashboard(forwarded);
        if (
          response.status === 401 &&
          !signedIn &&
          request.method === "GET" &&
          !url.pathname.startsWith("/api/")
        )
          return new Response(null, {
            status: 303,
            headers: { location: "/_dev/login" },
          });
        return response;
      };
    },
  };
}
