/**
 * A fake GitHub (API and codeload) behind a `fetch` function, for offline tests. It checks the App
 * JWT's signature, scopes tokens to the repository IDs they were minted for, and serves the
 * tarball through a redirect like github.com does.
 */

export interface FakeRepo {
  id: number;
  fullName: string;
  /** `heads/main` -> commit SHA; `tags/v1` -> tag object SHA or commit SHA. */
  refs: Record<string, { type: "commit" | "tag"; sha: string }>;
  /** Annotated tag objects. */
  tags?: Record<string, { type: "commit" | "tag"; sha: string }>;
  /** For each head: its ancestors (the compare API's answer). */
  ancestors?: Record<string, readonly string[]>;
  /** Archives by commit SHA. */
  archives: Record<string, Uint8Array>;
}

export interface FakeGithubOptions {
  appId: string;
  installationId: number;
  publicKey: CryptoKey;
  repos: FakeRepo[];
  now?: () => number;
  /** Override the token response (permissions, repositories) for tests. */
  tokenResponse?: (body: Record<string, unknown>) => Record<string, unknown>;
  /** Where the tarball endpoint redirects (default codeload.github.com). */
  archiveOrigin?: string;
}

export interface Call {
  method: string;
  url: string;
  authorization: string | null;
}

function base64UrlDecode(text: string): Uint8Array {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

export function fakeGithub(options: FakeGithubOptions) {
  const calls: Call[] = [];
  const tokens = new Map<string, { repoIds: number[]; expiresAt: number }>();
  const now = options.now ?? Date.now;
  let counter = 0;
  const state = { oversize: false, failTokens: false };

  async function verifyJwt(header: string | null): Promise<boolean> {
    const token = header?.replace(/^Bearer /, "") ?? "";
    const [h, p, s] = token.split(".");
    if (!h || !p || !s) return false;
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      options.publicKey,
      base64UrlDecode(s) as BufferSource,
      new TextEncoder().encode(`${h}.${p}`) as BufferSource,
    );
    if (!ok) return false;
    const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(p)));
    const t = Math.floor(now() / 1000);
    return (
      claims.iss === options.appId &&
      claims.iat <= t &&
      claims.exp > t &&
      claims.exp - claims.iat <= 600
    );
  }

  function repoFor(header: string | null, fullName: string) {
    const token = tokens.get(header?.replace(/^Bearer /, "") ?? "");
    if (!token || token.expiresAt <= now()) return { status: 401 as const };
    const repo = options.repos.find(
      (r) => r.fullName.toLowerCase() === fullName.toLowerCase(),
    );
    // A token scoped to other repository IDs sees nothing else.
    if (!repo || !token.repoIds.includes(repo.id))
      return { status: 404 as const };
    return { repo };
  }

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      url: url.href,
      authorization: headers.get("authorization"),
    });
    const archiveOrigin =
      options.archiveOrigin ?? "https://codeload.github.com";
    if (url.origin === new URL(archiveOrigin).origin) {
      const sha = url.pathname.split("/").at(-1) ?? "";
      if (headers.get("authorization"))
        return json(400, { message: "codeload takes no token" });
      if (url.searchParams.get("token") !== "pre-signed") return json(403, {});
      for (const repo of options.repos) {
        const body = repo.archives[sha];
        if (!body) continue;
        const served = state.oversize
          ? new Uint8Array(body.length + 4096)
          : body;
        return new Response(served as BodyInit, {
          status: 200,
          headers: { "content-type": "application/x-gzip" },
        });
      }
      return json(404, {});
    }
    if (url.origin !== "https://api.github.com") return json(599, {});
    const path = decodeURIComponent(url.pathname);
    const install = `/app/installations/${options.installationId}/access_tokens`;
    if (method === "POST" && path.startsWith("/app/installations/")) {
      if (path !== install) return json(404, { message: "Not Found" });
      if (!(await verifyJwt(headers.get("authorization"))))
        return json(401, { message: "A JSON web token could not be decoded" });
      if (state.failTokens) return json(503, {});
      const body = JSON.parse(String(init?.body ?? "{}"));
      const repoIds: number[] = body.repository_ids ?? [];
      if (repoIds.some((id) => !options.repos.some((r) => r.id === id)))
        return json(422, {
          message: "There is at least one repository that does not exist",
        });
      const token = `ghs_${String(++counter).padStart(36, "0")}`;
      const expiresAt = now() + 3_600_000;
      tokens.set(token, { repoIds, expiresAt });
      const response = {
        token,
        expires_at: new Date(expiresAt).toISOString(),
        permissions: { ...body.permissions, metadata: "read" },
        repository_selection: "selected",
        repositories: repoIds.map((id) => ({ id })),
      };
      return json(
        201,
        options.tokenResponse ? options.tokenResponse(response) : response,
      );
    }
    const match = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    if (!match) return json(404, {});
    const found = repoFor(headers.get("authorization"), match[1] as string);
    if (!found.repo) return json(found.status, {});
    const repo = found.repo;
    const rest = match[2] ?? "";
    if (rest === "")
      return json(200, { id: repo.id, full_name: repo.fullName });
    const m0 = /^\/git\/ref\/(.+)$/.exec(rest);
    if (m0) {
      const m = m0;
      const target = repo.refs[m[1] as string];
      if (!target) return json(404, { message: "Not Found" });
      return json(200, { ref: `refs/${m[1]}`, object: target });
    }
    const m1 = /^\/git\/tags\/([0-9a-f]+)$/.exec(rest);
    if (m1) {
      const m = m1;
      const tag = repo.tags?.[m[1] as string];
      if (!tag) return json(404, {});
      return json(200, { sha: m[1], object: tag });
    }
    const m2 = /^\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(rest);
    if (m2) {
      const m = m2;
      const [base, head] = [m[1] as string, m[2] as string];
      const known = new Set([
        ...Object.values(repo.refs).map((r) => r.sha),
        ...Object.values(repo.ancestors ?? {}).flat(),
      ]);
      if (!known.has(base)) return json(404, { message: "Not Found" });
      if (repo.ancestors?.[head]?.includes(base))
        return json(200, { status: "ahead", merge_base_commit: { sha: base } });
      return json(200, {
        status: "diverged",
        merge_base_commit: { sha: "f".repeat(40) },
      });
    }
    const m3 = /^\/tarball\/([0-9a-f]+)$/.exec(rest);
    if (m3) {
      const m = m3;
      const sha = m[1] as string;
      if (!repo.archives[sha]) return json(404, {});
      return new Response(null, {
        status: 302,
        headers: {
          location: `${archiveOrigin}/${repo.fullName}/legacy.tar.gz/${sha}?token=pre-signed`,
        },
      });
    }
    return json(404, {});
  };
  return { fetch, calls, state, tokens };
}

/** An RSA key pair for the App, with the private key as PKCS#8 PEM. */
export async function appKeyPair(): Promise<{
  pem: string;
  publicKey: CryptoKey;
}> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  let binary = "";
  for (const byte of pkcs8) binary += String.fromCharCode(byte);
  const lines = btoa(binary).match(/.{1,64}/g) ?? [];
  return {
    pem: `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`,
    publicKey: pair.publicKey,
  };
}
