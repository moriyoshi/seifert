import { createPrivateKey } from "node:crypto";
import {
  deriveAccess,
  parseStackSource,
  type SourceError,
  type StackSource,
  validateDeployment,
} from "@moriyoshi/seifert-core";
import {
  exampleDeployment,
  runSourceContract,
} from "@moriyoshi/seifert-testing";
import { beforeAll, describe, expect, it } from "vitest";
import { importAppPrivateKey } from "./app-jwt.js";
import { create, githubAppSource } from "./index.js";
import {
  appKeyPair,
  type FakeRepo,
  fakeGithub,
} from "./test-support/fake-github.js";

const HEAD = "1".repeat(40);
const OLDER = "2".repeat(40);
const FORK = "3".repeat(40);
const TAGGED = "4".repeat(40);
const TAG_OBJECT = "5".repeat(40);
const ARCHIVE = new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3, 4, 5, 6, 7, 8]);

let keys: Awaited<ReturnType<typeof appKeyPair>>;
beforeAll(async () => {
  keys = await appKeyPair();
});

const stackOf = (raw: Record<string, unknown> = {}): StackSource => {
  const parsed = parseStackSource(
    {
      type: "github",
      repoId: 42,
      repo: "org/infra",
      path: "envs/prod",
      ...raw,
    },
    "source",
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.source;
};

function world(
  overrides: {
    repos?: FakeRepo[];
    tokenResponse?: Parameters<typeof fakeGithub>[0]["tokenResponse"];
    maxArchiveBytes?: number;
    pem?: string;
  } = {},
) {
  const repos: FakeRepo[] = overrides.repos ?? [
    {
      id: 42,
      fullName: "org/infra",
      refs: {
        "heads/main": { type: "commit", sha: HEAD },
        "tags/v1": { type: "tag", sha: TAG_OBJECT },
      },
      tags: { [TAG_OBJECT]: { type: "commit", sha: TAGGED } },
      ancestors: { [HEAD]: [OLDER] },
      archives: { [HEAD]: ARCHIVE, [OLDER]: ARCHIVE, [TAGGED]: ARCHIVE },
    },
    {
      id: 43,
      fullName: "org/fork",
      refs: { "heads/main": { type: "commit", sha: FORK } },
      archives: { [FORK]: ARCHIVE },
    },
  ];
  const github = fakeGithub({
    appId: "1234",
    installationId: 99,
    publicKey: keys.publicKey,
    repos,
    ...(overrides.tokenResponse
      ? { tokenResponse: overrides.tokenResponse }
      : {}),
  });
  const reads: string[] = [];
  const source = create(
    {
      appId: "1234",
      installationId: 99,
      ...(overrides.maxArchiveBytes
        ? { maxArchiveBytes: overrides.maxArchiveBytes }
        : {}),
    },
    {
      fetch: github.fetch,
      environment: { SEIFERT_GITHUB_APP_KEY_SECRET: "arn:secret" },
      secretSource: {
        read: async (id) => {
          reads.push(id);
          return overrides.pem ?? keys.pem;
        },
      },
    },
  );
  return { github, source, reads };
}

async function refusal(promise: Promise<unknown>): Promise<SourceError> {
  try {
    await promise;
  } catch (error) {
    return error as SourceError;
  }
  throw new Error("expected a refusal");
}

runSourceContract("source-github-app", () => {
  const w = world({ maxArchiveBytes: 1024 });
  return {
    source: w.source,
    stack: stackOf(),
    request: { ref: "refs/heads/main" },
    version: HEAD,
    archive: ARCHIVE,
    missing: { ref: "refs/heads/nope" },
    malformed: { ref: "main" },
    unpinned: [
      { sha: "main" },
      { sha: HEAD.slice(0, 7) },
      { repoId: "42" },
      { digest: "md5:x" },
    ],
    otherKind: (() => {
      const parsed = parseStackSource(
        { type: "s3", bucket: "infra-src", key: "a.tgz" },
        "s",
      );
      if (!parsed.ok) throw new Error("fixture");
      return parsed.source;
    })(),
    requests: () => w.github.calls.length,
    oversize: () => {
      w.github.state.oversize = true;
    },
  };
});

describe("source-github-app", () => {
  it("scopes every installation token to the repository ID, contents: read", async () => {
    const { github, source, reads } = world();
    await source.resolve(stackOf(), { ref: "refs/heads/main" });
    const mint = github.calls.find((c) => c.method === "POST");
    expect(mint?.url).toBe(
      "https://api.github.com/app/installations/99/access_tokens",
    );
    expect(reads).toEqual(["arn:secret"]);
    const [token] = [...github.tokens.values()];
    expect(token?.repoIds).toEqual([42]);
  });

  it("reuses the resolve token and mints a fresh one for each job", async () => {
    const { github, source } = world();
    const pinned = await source.resolve(stackOf(), { ref: "refs/heads/main" });
    await source.resolve(stackOf(), { ref: "refs/heads/main" });
    expect(github.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    const a = await source.mint(pinned);
    const b = await source.mint(pinned);
    expect(a?.token).not.toBe(b?.token);
    expect(github.calls.filter((c) => c.method === "POST")).toHaveLength(3);
  });

  it("peels annotated tags to their commit", async () => {
    const { source } = world();
    const pinned = await source.resolve(stackOf(), { ref: "refs/tags/v1" });
    expect(pinned).toMatchObject({ sha: TAGGED, ref: "refs/tags/v1" });
  });

  it("pins a requested commit only when it is on the ref", async () => {
    const { source } = world();
    expect(
      await source.resolve(stackOf(), { ref: "refs/heads/main", sha: OLDER }),
    ).toMatchObject({ sha: OLDER });
    expect(
      await source.resolve(stackOf(), { ref: "refs/heads/main", sha: HEAD }),
    ).toMatchObject({ sha: HEAD });
    // A commit GitHub would serve through the fork network, but not on the ref.
    const refused = await refusal(
      source.resolve(stackOf(), { ref: "refs/heads/main", sha: FORK }),
    );
    expect(refused).toMatchObject({ code: "not-allowed", path: "sha" });
  });

  it("enforces allowedRefs before asking GitHub", async () => {
    const { github, source } = world();
    const refused = await refusal(
      source.resolve(
        stackOf(),
        { ref: "refs/heads/dev" },
        { allowedRefs: ["refs/heads/main"] },
      ),
    );
    expect(refused).toMatchObject({ code: "not-allowed", path: "ref" });
    expect(github.calls).toHaveLength(0);
  });

  it("checks the repository by ID, not by name", async () => {
    // The registered name now answers as another repository (renamed and re-created).
    const { source } = world({
      repos: [
        {
          id: 42,
          fullName: "org/renamed",
          refs: { "heads/main": { type: "commit", sha: HEAD } },
          archives: {},
        },
        {
          id: 77,
          fullName: "org/infra",
          refs: { "heads/main": { type: "commit", sha: FORK } },
          archives: {},
        },
      ],
    });
    // The token is scoped to ID 42, so the impostor is invisible to it.
    expect(
      await refusal(source.resolve(stackOf(), { ref: "refs/heads/main" })),
    ).toMatchObject({ code: "not-found", path: "source.repo" });
  });

  it("refuses an identity mismatch even if GitHub answered for the name", async () => {
    const github = fakeGithub({
      appId: "1234",
      installationId: 99,
      publicKey: keys.publicKey,
      repos: [
        {
          id: 42,
          fullName: "org/infra",
          refs: { "heads/main": { type: "commit", sha: HEAD } },
          archives: {},
        },
      ],
    });
    // Defence in depth: the name answers with another ID despite the token's scope.
    const lying: typeof fetch = async (input, init) => {
      const response = await github.fetch(input, init);
      return String(input).endsWith("/repos/org/infra")
        ? new Response(JSON.stringify({ id: 77, full_name: "org/infra" }), {
            status: 200,
          })
        : response;
    };
    const source = create(
      { appId: "1234", installationId: 99, privateKeySecret: "k" },
      { fetch: lying, secretSource: { read: async () => keys.pem } },
    );
    expect(
      await refusal(source.resolve(stackOf(), { ref: "refs/heads/main" })),
    ).toMatchObject({ code: "denied", path: "source.repoId" });
  });

  it("refuses a token with more than contents: read, or for other repositories", async () => {
    const wide = world({
      tokenResponse: (r) => ({ ...r, permissions: { contents: "write" } }),
    });
    expect(
      await refusal(wide.source.resolve(stackOf(), { ref: "refs/heads/main" })),
    ).toMatchObject({ code: "denied" });
    const broad = world({
      tokenResponse: (r) => ({ ...r, repositories: [{ id: 42 }, { id: 43 }] }),
    });
    expect(
      await refusal(
        broad.source.resolve(stackOf(), { ref: "refs/heads/main" }),
      ),
    ).toMatchObject({ code: "denied" });
  });

  it("fetches through one redirect, sending the token to the API only", async () => {
    const { github, source } = world();
    const pinned = await source.resolve(stackOf(), { ref: "refs/heads/main" });
    const access = await source.mint(pinned);
    const archive = await source.fetch(pinned, access);
    expect(archive.stripTopLevel).toBe(true);
    expect(
      new Uint8Array(await new Response(archive.body).arrayBuffer()),
    ).toEqual(ARCHIVE);
    const tarball = github.calls.find((c) => c.url.includes("/tarball/"));
    expect(tarball?.url).toBe(
      `https://api.github.com/repos/org/infra/tarball/${HEAD}`,
    );
    expect(tarball?.authorization).toBe(`Bearer ${access?.token}`);
    const codeload = github.calls.find((c) =>
      c.url.startsWith("https://codeload.github.com/"),
    );
    expect(codeload?.authorization).toBeNull();
  });

  it("refuses a redirect to a host that is not an archive host", async () => {
    const github = fakeGithub({
      appId: "1234",
      installationId: 99,
      publicKey: keys.publicKey,
      archiveOrigin: "https://evil.example.com",
      repos: [
        {
          id: 42,
          fullName: "org/infra",
          refs: { "heads/main": { type: "commit", sha: HEAD } },
          archives: { [HEAD]: ARCHIVE },
        },
      ],
    });
    const source = create(
      { appId: "1234", installationId: 99, privateKeySecret: "k" },
      { fetch: github.fetch, secretSource: { read: async () => keys.pem } },
    );
    const pinned = await source.resolve(stackOf(), { ref: "refs/heads/main" });
    expect(
      await refusal(source.fetch(pinned, await source.mint(pinned))),
    ).toMatchObject({ code: "denied" });
  });

  it("fetches in the runner without a private key, and needs the minted token", async () => {
    const { source: api } = world();
    const pinned = await api.resolve(stackOf(), { ref: "refs/heads/main" });
    const access = await api.mint(pinned);
    const { github } = world();
    // A runner-side instance: no secret source, no key binding.
    const runner = create(
      { appId: "1234", installationId: 99 },
      { fetch: github.fetch },
    );
    expect(await refusal(runner.fetch(pinned, null))).toMatchObject({
      code: "denied",
    });
    expect(
      await refusal(runner.resolve(stackOf(), { ref: "refs/heads/main" })),
    ).toMatchObject({
      code: "denied",
    });
    // The other world never minted this token.
    expect(await refusal(runner.fetch(pinned, access))).toMatchObject({
      code: "denied",
    });
  });

  it("accepts the PKCS#1 PEM GitHub issues", async () => {
    const pkcs1 = createPrivateKey(keys.pem)
      .export({ type: "pkcs1", format: "pem" })
      .toString();
    expect(pkcs1).toMatch(/BEGIN RSA PRIVATE KEY/);
    await expect(importAppPrivateKey(pkcs1)).resolves.toBeDefined();
    const { source } = world({ pem: pkcs1 });
    await expect(
      source.resolve(stackOf(), { ref: "refs/heads/main" }),
    ).resolves.toMatchObject({
      sha: HEAD,
    });
    const bad = world({
      pem: "-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----",
    });
    expect(
      await refusal(bad.source.resolve(stackOf(), { ref: "refs/heads/main" })),
    ).toMatchObject({
      code: "denied",
    });
  });

  it("maps a GitHub outage to unavailable", async () => {
    const { github, source } = world();
    github.state.failTokens = true;
    expect(
      await refusal(source.resolve(stackOf(), { ref: "refs/heads/main" })),
    ).toMatchObject({ code: "unavailable" });
  });

  it("validates in a deployment: fetch needs no policy, resolve and mint read the key", () => {
    const deployment = exampleDeployment();
    deployment.sources = {
      github: githubAppSource({ appId: 1, installationId: 2 }),
    };
    expect(validateDeployment(deployment)).toEqual([]);
    const grants = deriveAccess(deployment).grants.filter(
      (g) => g.selection === "source-github",
    );
    expect(
      grants
        .map(
          (g) =>
            `${g.functionId}:${g.capability}:${g.policyOutput ? "policy" : "none"}`,
        )
        .sort(),
    ).toEqual([
      "api:resolve:policy",
      "runner:fetch:none",
      "shared:mint:policy",
    ]);
  });
});
