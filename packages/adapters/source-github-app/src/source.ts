import {
  boundedBody,
  type Clock,
  contentLength,
  type Logger,
  type PinnedGithubSource,
  type PinnedSource,
  type ResolveOptions,
  requirePinned,
  type Source,
  type SourceAccess,
  type SourceArchive,
  SourceError,
  type SourceRequest,
  type StackSource,
  sourceRequestIssues,
} from "@moriyoshi/seifert-core";
import { appJwt, importAppPrivateKey } from "./app-jwt.js";

export interface GithubAppSourceOptions {
  appId: string | number;
  installationId: number;
  /** `https://api.github.com`, or a GitHub Enterprise Server's `https://<host>/api/v3`. */
  apiUrl: string;
  /** Hosts the tarball endpoint may redirect to (`codeload.github.com` for github.com). */
  archiveHosts: readonly string[];
  /** The App's private key PEM, read only when a token is needed (`resolve`, `mint`). */
  privateKey?: () => Promise<string>;
  maxArchiveBytes: number;
  requestTimeoutMs: number;
  archiveTimeoutMs: number;
  fetch: typeof fetch;
  clock: Clock;
  logger?: Logger;
}

/** Re-mint a cached token for `resolve` this long before GitHub's expiry. */
const TOKEN_MARGIN_MS = 5 * 60_000;
/** Annotated tags pointing at tags: how many to follow before refusing. */
const MAX_TAG_DEPTH = 4;

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Each path segment percent-encoded (refs may contain characters URLs treat specially). */
const encodePath = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");

/**
 * The GitHub App source (ARCHITECTURE.md, "Sources"):
 *
 * - every installation token is scoped to the one repository by ID (`repository_ids`) with
 *   `contents: read`, so a renamed or re-created repository under the registered name is
 *   unreachable with it; `resolve` also checks that the name still answers with the registered ID;
 * - `resolve` reads the ref through the git refs API (an exact ref, peeling annotated tags) and,
 *   when the request names a commit, requires that commit to be the ref's head or an ancestor of
 *   it, so a commit that only exists in a fork (GitHub shares objects across a fork network)
 *   cannot be pinned;
 * - `mint` exchanges the App JWT for a fresh token for the runner;
 * - `fetch` asks the tarball endpoint for the pinned commit with that token and follows exactly
 *   one redirect, to an allowed archive host over HTTPS, without the token.
 */
export class GithubAppSource implements Source {
  readonly kind = "github" as const;
  private key: Promise<CryptoKey> | undefined;
  private readonly tokens = new Map<number, SourceAccess>();
  private readonly api: URL;

  constructor(private readonly options: GithubAppSourceOptions) {
    const api = new URL(options.apiUrl);
    if (
      api.protocol !== "https:" ||
      api.username ||
      api.password ||
      api.search ||
      api.hash
    )
      throw new Error(
        "source-github-app: apiUrl must be an https URL without credentials, query or fragment",
      );
    this.api = api;
  }

  private url(path: string): string {
    return `${this.api.origin}${this.api.pathname.replace(/\/$/, "")}${path}`;
  }

  private async request(
    path: string,
    init: { method?: string; token: string; body?: Json; accept?: string },
  ): Promise<Response> {
    try {
      return await this.options.fetch(this.url(path), {
        method: init.method ?? "GET",
        headers: {
          accept: init.accept ?? "application/vnd.github+json",
          authorization: `Bearer ${init.token}`,
          "user-agent": "seifert",
          "x-github-api-version": "2022-11-28",
          ...(init.body ? { "content-type": "application/json" } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(this.options.requestTimeoutMs),
      });
    } catch (error) {
      this.options.logger?.warn("GitHub request failed", {
        path: path.split("/").slice(0, 2).join("/"),
      });
      throw new SourceError(
        "unavailable",
        `GitHub could not be reached (${error instanceof Error ? error.name : "error"})`,
      );
    }
  }

  private async json(
    response: Response,
    what: string,
    notFound: {
      code: "not-found" | "not-allowed";
      path: string;
      message: string;
    },
  ): Promise<Json> {
    if (response.status === 404 || response.status === 422)
      throw new SourceError(notFound.code, notFound.message, notFound.path);
    if (response.status === 401 || response.status === 403)
      throw new SourceError(
        "denied",
        `GitHub refused ${what} (${response.status})`,
      );
    if (response.status >= 300 && response.status < 400)
      throw new SourceError(
        "denied",
        `GitHub redirected ${what} (${response.status}): the repository was renamed or moved; update the registry`,
      );
    if (response.status === 429 || response.status >= 500)
      throw new SourceError(
        "unavailable",
        `GitHub failed ${what} (${response.status})`,
      );
    if (!response.ok)
      throw new SourceError(
        "corrupt",
        `GitHub answered ${what} with ${response.status}`,
      );
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new SourceError(
        "corrupt",
        `GitHub's answer to ${what} is not JSON`,
      );
    }
    const data = object(body);
    if (!data)
      throw new SourceError(
        "corrupt",
        `GitHub's answer to ${what} is not an object`,
      );
    return data;
  }

  private privateKey(): Promise<CryptoKey> {
    const read = this.options.privateKey;
    if (!read)
      return Promise.reject(
        new SourceError(
          "denied",
          "this role holds no GitHub App private key (only resolve and mint need one)",
        ),
      );
    this.key ??= read()
      .then(importAppPrivateKey)
      .catch((error: unknown) => {
        this.key = undefined;
        throw new SourceError(
          "denied",
          `the GitHub App private key is unusable: ${error instanceof Error ? error.message : "unreadable"}`,
        );
      });
    return this.key;
  }

  /** A fresh installation token scoped to the repository, `contents: read` only. */
  private async installationToken(repoId: number): Promise<SourceAccess> {
    const jwt = await appJwt(
      await this.privateKey(),
      this.options.appId,
      this.options.clock.now(),
    );
    const response = await this.request(
      `/app/installations/${this.options.installationId}/access_tokens`,
      {
        method: "POST",
        token: jwt,
        body: { repository_ids: [repoId], permissions: { contents: "read" } },
      },
    );
    const data = await this.json(response, "the installation token", {
      code: "not-found",
      path: "source.repoId",
      message: `the App's installation ${this.options.installationId} cannot reach repository ${repoId}`,
    });
    const token = data.token;
    const expiresAt =
      typeof data.expires_at === "string" ? Date.parse(data.expires_at) : NaN;
    if (
      typeof token !== "string" ||
      token.length < 16 ||
      !Number.isFinite(expiresAt)
    )
      throw new SourceError(
        "corrupt",
        "GitHub's installation token is malformed",
      );
    // The token must be what was asked for: read access to contents (and the metadata GitHub
    // always adds), on this one repository.
    const permissions = object(data.permissions) ?? {};
    for (const [name, level] of Object.entries(permissions))
      if (!(level === "read" && (name === "contents" || name === "metadata")))
        throw new SourceError(
          "denied",
          `GitHub granted ${name}: ${String(level)}; only contents: read was requested`,
        );
    if (data.repositories !== undefined) {
      const ids = Array.isArray(data.repositories)
        ? data.repositories.map((repo) => object(repo)?.id)
        : [];
      if (ids.length !== 1 || ids[0] !== repoId)
        throw new SourceError(
          "denied",
          "GitHub's installation token is not scoped to the one repository",
        );
    }
    return { token, expiresAt };
  }

  private async resolveToken(repoId: number): Promise<string> {
    const cached = this.tokens.get(repoId);
    if (cached && cached.expiresAt - TOKEN_MARGIN_MS > this.options.clock.now())
      return cached.token;
    const fresh = await this.installationToken(repoId);
    this.tokens.set(repoId, fresh);
    return fresh.token;
  }

  async resolve(
    stack: StackSource,
    request: SourceRequest,
    options: ResolveOptions = {},
  ): Promise<PinnedSource> {
    if (stack.kind !== "github")
      throw new SourceError(
        "invalid",
        `a GitHub source cannot resolve a ${stack.kind} stack`,
        "source.kind",
      );
    const issues = sourceRequestIssues(stack, request, options);
    if (issues.length) {
      const first = issues[0] as { path: string; message: string };
      throw new SourceError(
        first.path === "ref" && /allowedRefs/.test(first.message)
          ? "not-allowed"
          : "invalid",
        issues.map((i) => `${i.path}: ${i.message}`).join("; "),
        first.path,
      );
    }
    const ref = request.ref as string;
    const token = await this.resolveToken(stack.repoId);
    const repo = `/repos/${encodePath(stack.repo)}`;

    const identity = await this.json(
      await this.request(repo, { token }),
      "the repository",
      {
        code: "not-found",
        path: "source.repo",
        message: `${stack.repo} is not reachable as repository ${stack.repoId}`,
      },
    );
    if (identity.id !== stack.repoId)
      throw new SourceError(
        "denied",
        `${stack.repo} is repository ${String(identity.id)}, not the registered ${stack.repoId}`,
        "source.repoId",
      );

    const name = ref.slice("refs/".length);
    const found = await this.json(
      await this.request(`${repo}/git/ref/${encodePath(name)}`, { token }),
      "the ref",
      { code: "not-found", path: "ref", message: `${ref} does not exist` },
    );
    if (found.ref !== ref)
      throw new SourceError("not-found", `${ref} does not exist`, "ref");
    let target = object(found.object);
    for (let depth = 0; target?.type === "tag"; depth++) {
      if (
        depth >= MAX_TAG_DEPTH ||
        typeof target.sha !== "string" ||
        !SHA.test(target.sha)
      )
        throw new SourceError(
          "corrupt",
          `${ref} is a chain of tags too long to follow`,
        );
      const tag = await this.json(
        await this.request(`${repo}/git/tags/${target.sha}`, { token }),
        "the tag",
        {
          code: "not-found",
          path: "ref",
          message: `${ref}'s tag object is missing`,
        },
      );
      target = object(tag.object);
    }
    if (
      target?.type !== "commit" ||
      typeof target.sha !== "string" ||
      !SHA.test(target.sha)
    )
      throw new SourceError(
        "invalid",
        `${ref} does not point at a commit`,
        "ref",
      );
    const head = target.sha;

    let sha = head;
    if (request.sha !== undefined && request.sha !== head) {
      const compare = await this.json(
        await this.request(`${repo}/compare/${request.sha}...${head}`, {
          token,
        }),
        "the comparison",
        {
          code: "not-allowed",
          path: "sha",
          message: `${request.sha} is not a commit on ${ref}`,
        },
      );
      const base = object(compare.merge_base_commit);
      if (compare.status !== "ahead" || base?.sha !== request.sha)
        throw new SourceError(
          "not-allowed",
          `${request.sha} is not ${ref}'s head or an ancestor of it`,
          "sha",
        );
      sha = request.sha;
    }
    return {
      kind: "github",
      type: stack.type,
      repoId: stack.repoId,
      repo: stack.repo,
      ref,
      sha,
      path: stack.path,
      scope: stack.scope,
    };
  }

  async mint(pinned: PinnedSource): Promise<SourceAccess> {
    const source = requirePinned(pinned, "github") as PinnedGithubSource;
    return this.installationToken(source.repoId);
  }

  async fetch(
    pinned: PinnedSource,
    access: SourceAccess | null,
  ): Promise<SourceArchive> {
    const source = requirePinned(pinned, "github") as PinnedGithubSource;
    if (!access?.token)
      throw new SourceError(
        "denied",
        "fetching from GitHub needs the installation token minted for the job",
      );
    const first = await this.request(
      `/repos/${encodePath(source.repo)}/tarball/${source.sha}`,
      { token: access.token, accept: "application/vnd.github+json" },
    );
    let archive: Response = first;
    if (first.status >= 300 && first.status < 400) {
      const location = first.headers.get("location");
      let target: URL;
      try {
        target = new URL(location ?? "");
      } catch {
        throw new SourceError(
          "corrupt",
          "GitHub's tarball redirect has no valid location",
        );
      }
      if (
        target.protocol !== "https:" ||
        target.username ||
        target.password ||
        !this.options.archiveHosts.includes(target.hostname)
      )
        throw new SourceError(
          "denied",
          `GitHub redirected the tarball to ${target.protocol}//${target.hostname}, which is not an allowed archive host`,
        );
      try {
        // The redirect URL is pre-authorized; the installation token stays with GitHub's API.
        archive = await this.options.fetch(target.href, {
          headers: { "user-agent": "seifert" },
          redirect: "manual",
          signal: AbortSignal.timeout(this.options.archiveTimeoutMs),
        });
      } catch (error) {
        throw new SourceError(
          "unavailable",
          `the archive could not be downloaded (${error instanceof Error ? error.name : "error"})`,
        );
      }
    }
    if (archive.status === 404)
      throw new SourceError(
        "not-found",
        `commit ${source.sha} has no archive`,
        "source.sha",
      );
    if (archive.status === 401 || archive.status === 403)
      throw new SourceError(
        "denied",
        `GitHub refused the archive (${archive.status})`,
      );
    if (archive.status === 429 || archive.status >= 500)
      throw new SourceError(
        "unavailable",
        `GitHub failed the archive (${archive.status})`,
      );
    if (archive.status !== 200 || !archive.body)
      throw new SourceError(
        "corrupt",
        `GitHub answered the archive with ${archive.status}`,
      );
    return {
      format: "tar.gz",
      stripTopLevel: true,
      body: boundedBody(
        archive.body,
        this.options.maxArchiveBytes,
        contentLength(archive.headers),
      ),
    };
  }
}
