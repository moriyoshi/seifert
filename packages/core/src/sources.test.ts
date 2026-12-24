import { describe, expect, it } from "vitest";
import {
  boundedBody,
  isQualifiedRef,
  isSourceRelativePath,
  type PinnedGithubSource,
  parseGenerator,
  parsePinnedSource,
  parseStackSource,
  pinnedSourceIssues,
  pinnedVersion,
  registrySourceOptions,
  requirePinned,
  SourceError,
  type StackSource,
  sourceRequestIssues,
  treeDigest,
} from "./sources.js";
import { parseStackRegistry } from "./stack-registry.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const github = {
  type: "github",
  repoId: 123456789,
  repo: "org/infra",
  path: "envs/prod/network",
};
const s3 = {
  type: "s3",
  bucket: "infra-src",
  key: "prod/network/stack.tar.gz",
};

function parsed(
  raw: unknown,
  sources?: Parameters<typeof parseStackSource>[2],
) {
  const result = parseStackSource(raw, "stacks.x.source", sources);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.source;
}
function issues(
  raw: unknown,
  sources?: Parameters<typeof parseStackSource>[2],
): string[] {
  const result = parseStackSource(raw, "stacks.x.source", sources);
  return result.ok ? [] : result.issues.map((i) => `${i.path}: ${i.message}`);
}

describe("stack sources", () => {
  it("parses a GitHub source with the scope defaulting to the path", () => {
    expect(parsed(github)).toEqual({
      ...github,
      kind: "github",
      scope: "envs/prod/network",
    });
    expect(parsed({ ...github, scope: "." }).scope).toBe(".");
    expect(parsed({ ...github, path: undefined }).path).toBe(".");
  });

  it("parses an S3 source of one archive object", () => {
    expect(parsed(s3)).toEqual({ ...s3, kind: "s3", path: ".", scope: "." });
  });

  it("refuses the prefix form for S3, naming the setting", () => {
    expect(
      issues({ type: "s3", bucket: "infra-src", prefix: "prod/network/" }),
    ).toEqual([
      "stacks.x.source.prefix: an S3 source is one archive object (key): a prefix of many objects cannot be pinned by one versionId",
    ]);
  });

  it("refuses malformed fields with their paths", () => {
    expect(issues({ ...github, repoId: "123" })[0]).toMatch(
      /^stacks\.x\.source\.repoId:/,
    );
    expect(issues({ ...github, repo: "infra" })[0]).toMatch(
      /^stacks\.x\.source\.repo:/,
    );
    for (const path of ["../x", "/abs", "a//b", "a/./b", "a\\b", "a/", ""])
      expect(issues({ ...github, path })[0]).toMatch(
        /^stacks\.x\.source\.path:/,
      );
    expect(issues({ ...github, extra: 1 })[0]).toMatch(/^stacks\.x\.source/);
    expect(issues({ ...github, scope: "envs/dev" })).toEqual([
      "stacks.x.source.scope: must be the stack's path or an ancestor of it",
    ]);
    expect(issues({ ...s3, key: "prod/network/" })[0]).toMatch(
      /^stacks\.x\.source\.key:/,
    );
    expect(issues({ ...s3, key: "prod/network.zip" })[0]).toMatch(
      /\.tar\.gz or \.tgz/,
    );
    expect(issues({ ...s3, key: "prod/../x.tgz" })[0]).toMatch(
      /^stacks\.x\.source\.key:/,
    );
    expect(issues({ ...s3, bucket: "infra.src" })[0]).toMatch(
      /^stacks\.x\.source\.bucket:/,
    );
    expect(issues({ ...s3, bucket: "xn--abc" })[0]).toMatch(/reserves/);
  });

  it("maps the type to a deployment source and checks S3 locations", () => {
    const sources = {
      repos: { kind: "github" as const },
      archives: {
        kind: "s3" as const,
        locations: [{ bucket: "infra-src", prefix: "prod/" }],
      },
    };
    expect(parsed({ ...github, type: "repos" }, sources).kind).toBe("github");
    expect(parsed({ ...s3, type: "archives" }, sources).kind).toBe("s3");
    expect(issues({ ...github, type: "github" }, sources)).toEqual([
      'stacks.x.source.type: no source "github" in the deployment',
    ]);
    expect(
      issues({ ...s3, type: "archives", key: "dev/stack.tgz" }, sources),
    ).toEqual([
      'stacks.x.source.key: s3://infra-src/dev/stack.tgz is outside the locations of source "archives"',
    ]);
    expect(issues({ ...github, type: "other" })[0]).toMatch(
      /must be one of github, s3/,
    );
  });

  it("keeps a stack's S3 archive under its own prefix, so fetch can be scoped by stack", () => {
    const sources = {
      archives: {
        kind: "s3" as const,
        locations: [{ bucket: "infra-src", prefix: "prod/" }],
      },
    };
    const of = (key: string) =>
      parseStackSource(
        { ...s3, type: "archives", key },
        "stacks.net.source",
        sources,
        "net",
      );
    expect(of("prod/net/stack.tar.gz").ok).toBe(true);
    expect(of("prod/network/stack.tar.gz")).toEqual({
      ok: false,
      issues: [
        {
          path: "stacks.net.source.key",
          message:
            "must lie under <location prefix>net/ (the stack's own prefix): the runner may read only its job's stack's archives",
        },
      ],
    });
  });

  it("reads the registry's view of the deployment's sources from selections", () => {
    expect(
      registrySourceOptions({
        gh: {
          manifest: { capabilities: { sourceKind: "github" } },
          config: {},
        },
        s3: {
          manifest: { capabilities: { sourceKind: "s3" } },
          config: { locations: [{ bucket: "b-1", prefix: "p/" }] },
        },
      }),
    ).toEqual({
      gh: { kind: "github" },
      s3: { kind: "s3", locations: [{ bucket: "b-1", prefix: "p/" }] },
    });
    expect(() =>
      registrySourceOptions({
        x: { manifest: { capabilities: {} }, config: {} },
      }),
    ).toThrow(/sources\.x/);
  });

  it("checks relative paths strictly", () => {
    expect(isSourceRelativePath(".")).toBe(true);
    expect(isSourceRelativePath("a/b.c/d")).toBe(true);
    for (const bad of ["", "./a", "a/..", "a\u0000b", "a\nb", "/a"])
      expect(isSourceRelativePath(bad)).toBe(false);
  });
});

describe("generators", () => {
  it("parses a pinned errtraq generator", () => {
    expect(
      parseGenerator(
        { tool: "errtraq", version: "1.2.3", stackFile: "deploy/stack.ts" },
        "g",
      ),
    ).toEqual({
      ok: true,
      generator: {
        tool: "errtraq",
        version: "1.2.3",
        stackFile: "deploy/stack.ts",
      },
    });
    expect(parseGenerator(null, "g")).toEqual({ ok: true, generator: null });
    expect(parseGenerator(undefined, "g")).toEqual({
      ok: true,
      generator: null,
    });
  });

  it("refuses unknown tools, loose versions and escaping files", () => {
    const paths = (raw: unknown, installed?: Record<string, string[]>) => {
      const result = parseGenerator(raw, "g", installed);
      return result.ok ? [] : result.issues.map((i) => i.path);
    };
    expect(paths({ tool: "cdktf", version: "1.0.0", stackFile: "a" })).toEqual([
      "g.tool",
    ]);
    expect(
      paths({ tool: "errtraq", version: "^1.0.0", stackFile: "a" }),
    ).toEqual(["g.version"]);
    expect(
      paths({ tool: "errtraq", version: "1.0.0", stackFile: "../a" }),
    ).toEqual(["g.stackFile"]);
    expect(
      paths({ tool: "errtraq", version: "1.0.0", stackFile: "." }),
    ).toEqual(["g.stackFile"]);
    expect(
      paths(
        { tool: "errtraq", version: "1.0.0", stackFile: "a" },
        { errtraq: ["1.1.0"] },
      ),
    ).toEqual(["g.version"]);
    expect(
      paths(
        { tool: "errtraq", version: "1.1.0", stackFile: "a", shell: "x" },
        { errtraq: ["1.1.0"] },
      ),
    ).toEqual(["g"]);
  });
});

describe("the registry with sources and generators", () => {
  const entry = (overrides: Record<string, unknown> = {}) => ({
    source: github,
    terraform: { version: "~> 1.15.0" },
    executor: "ecs",
    maxTimeout: "45m",
    target: {
      accountId: "111111111111",
      region: "ap-northeast-1",
      roleArn: "arn:aws:iam::111111111111:role/seifert-target",
    },
    planAccess: { roleArn: "arn:aws:iam::111111111111:role/seifert-plan" },
    approval: "none",
    ...overrides,
  });
  const paths = (input: unknown, options = {}) => {
    const result = parseStackRegistry(input, options);
    return result.ok ? [] : result.issues.map((i) => `${i.path}: ${i.message}`);
  };

  it("keeps the parsed source and generator on the view", () => {
    const result = parseStackRegistry({
      a: entry({
        generator: {
          tool: "errtraq",
          version: "1.0.0",
          stackFile: "stack.ts",
        },
      }),
    });
    const stack = result.ok ? result.registry.get("a") : undefined;
    expect(stack?.source).toMatchObject({ kind: "github", repoId: 123456789 });
    expect(stack?.generator).toMatchObject({ tool: "errtraq" });
    const plain = parseStackRegistry({ a: entry() });
    expect(plain.ok && plain.registry.get("a")?.generator).toBeNull();
  });

  it("names every source and generator problem by path", () => {
    expect(
      paths({
        a: entry({ source: { type: "s3", bucket: "b-1", prefix: "x/" } }),
      }),
    ).toEqual([
      "stacks.a.source.prefix: an S3 source is one archive object (key): a prefix of many objects cannot be pinned by one versionId",
    ]);
    expect(
      paths({ a: entry({ generator: { tool: "terragrunt", version: "1" } }) }),
    ).toEqual([
      "stacks.a.generator.tool: must be one of errtraq (the generators the runner image ships)",
    ]);
    expect(
      paths({
        a: entry({
          source: s3,
          preconditions: { allowedRefs: ["refs/heads/main"] },
          requireSourceShaClaim: true,
        }),
      }),
    ).toEqual([
      "stacks.a.preconditions.allowedRefs: allowedRefs apply to GitHub sources only",
      "stacks.a.requireSourceShaClaim: applies to GitHub sources only (an S3 source has no commit SHA)",
    ]);
    expect(
      paths(
        {
          a: entry({
            generator: { tool: "errtraq", version: "2.0.0", stackFile: "s.ts" },
          }),
        },
        { generators: { errtraq: ["1.0.0"] } },
      ),
    ).toEqual([
      "stacks.a.generator.version: the runner image ships errtraq 1.0.0, not 2.0.0",
    ]);
  });
});

describe("pinned sources", () => {
  const pinnedGithub = {
    kind: "github",
    type: "github",
    repoId: 123456789,
    repo: "org/infra",
    ref: "refs/heads/main",
    sha: SHA,
    path: "envs/prod/network",
    scope: "envs/prod/network",
  };
  const pinnedS3 = {
    kind: "s3",
    type: "s3",
    bucket: "infra-src",
    key: "prod/network/stack.tar.gz",
    versionId: "3HL4kqtJlcpXroDTDmJ+rmSpXd3dIbrHY",
    path: ".",
    scope: ".",
  };

  it("accepts immutable versions only", () => {
    expect(parsePinnedSource(pinnedGithub).ok).toBe(true);
    expect(parsePinnedSource(pinnedS3).ok).toBe(true);
    for (const sha of [
      "main",
      "refs/heads/main",
      SHA.slice(0, 12),
      SHA.toUpperCase(),
    ])
      expect(parsePinnedSource({ ...pinnedGithub, sha }).ok).toBe(false);
    for (const versionId of ["null", "", "a b"])
      expect(parsePinnedSource({ ...pinnedS3, versionId }).ok).toBe(false);
    const { versionId: _, ...unversioned } = pinnedS3;
    expect(parsePinnedSource(unversioned)).toMatchObject({
      ok: false,
      issues: [{ path: "source.versionId" }],
    });
    expect(parsePinnedSource({ ...pinnedS3, digest: "sha256:00" }).ok).toBe(
      false,
    );
  });

  it("refuses to fetch anything unpinned or of another kind", () => {
    expect(() =>
      requirePinned({ ...pinnedGithub, sha: "main" }, "github"),
    ).toThrow(
      expect.objectContaining({ code: "not-pinned", path: "source.sha" }),
    );
    expect(() => requirePinned(pinnedS3, "github")).toThrow(
      expect.objectContaining({ code: "invalid" }),
    );
    expect(pinnedVersion(requirePinned(pinnedS3, "s3"))).toBe(
      pinnedS3.versionId,
    );
  });

  it("checks a pinned source against the stack's entry", () => {
    const stack = parsed(github) as StackSource;
    const pinned = requirePinned(pinnedGithub, "github") as PinnedGithubSource;
    expect(pinnedSourceIssues(stack, pinned)).toEqual([]);
    expect(pinnedSourceIssues(stack, { ...pinned, repo: "ORG/Infra" })).toEqual(
      [],
    );
    expect(
      pinnedSourceIssues(stack, { ...pinned, repoId: 1, path: "." }).map(
        (i) => i.path,
      ),
    ).toEqual(["source.path", "source.repoId"]);
    expect(
      pinnedSourceIssues(stack, requirePinned(pinnedS3, "s3")).map(
        (i) => i.path,
      ),
    ).toContain("source.kind");
  });
});

describe("source requests", () => {
  const stack = parsed(github);
  const bucket = parsed(s3);

  it("requires a qualified ref for GitHub, optionally with a commit", () => {
    expect(sourceRequestIssues(stack, { ref: "refs/heads/main" })).toEqual([]);
    expect(
      sourceRequestIssues(stack, { ref: "refs/tags/v1.2.3", sha: SHA }),
    ).toEqual([]);
    expect(sourceRequestIssues(stack, { sha: SHA }).map((i) => i.path)).toEqual(
      ["ref"],
    );
    expect(
      sourceRequestIssues(stack, { ref: "main", versionId: "v" }).map(
        (i) => i.path,
      ),
    ).toEqual(["versionId", "ref"]);
    expect(
      sourceRequestIssues(stack, { ref: "refs/heads/main", sha: "abc" }).map(
        (i) => i.path,
      ),
    ).toEqual(["sha"]);
  });

  it("applies allowedRefs exactly", () => {
    const options = { allowedRefs: ["refs/heads/main"] };
    expect(
      sourceRequestIssues(stack, { ref: "refs/heads/main" }, options),
    ).toEqual([]);
    expect(
      sourceRequestIssues(stack, { ref: "refs/heads/main2" }, options),
    ).toEqual([
      {
        path: "ref",
        message: "refs/heads/main2 is not in the stack's allowedRefs",
      },
    ]);
  });

  it("takes only a version for S3", () => {
    expect(sourceRequestIssues(bucket, {})).toEqual([]);
    expect(sourceRequestIssues(bucket, { versionId: "abc" })).toEqual([]);
    expect(
      sourceRequestIssues(bucket, { ref: "refs/heads/main", sha: SHA }).map(
        (i) => i.path,
      ),
    ).toEqual(["ref", "sha"]);
    expect(
      sourceRequestIssues(bucket, { versionId: "null" }).map((i) => i.path),
    ).toEqual(["versionId"]);
  });

  it("follows git's ref-name rules", () => {
    for (const ok of [
      "refs/heads/main",
      "refs/heads/feature/x-1",
      "refs/tags/v1.0",
    ])
      expect(isQualifiedRef(ok)).toBe(true);
    for (const bad of [
      "main",
      "refs/remotes/origin/main",
      "refs/heads/",
      "refs/heads/a..b",
      "refs/heads/a.lock",
      "refs/heads/.hidden",
      "refs/heads/a b",
      "refs/heads/a~1",
      "refs/heads/a^",
      "refs/heads/a:b",
      "refs/heads/a@{1}",
      "refs/heads/@",
      "refs/heads/a//b",
      "refs/heads/a.",
      "refs/heads/a\u0001",
    ])
      expect(isQualifiedRef(bad)).toBe(false);
  });
});

describe("tree digests", () => {
  const file = (path: string, sha256 = "a".repeat(64), executable = false) => ({
    path,
    type: "file" as const,
    sha256,
    executable,
  });

  it("does not depend on entry order and pins every attribute", async () => {
    const base = await treeDigest([
      file("b"),
      file("a"),
      { path: "l", type: "symlink", target: "a" },
    ]);
    expect(base).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      await treeDigest([
        { path: "l", type: "symlink", target: "a" },
        file("a"),
        file("b"),
      ]),
    ).toBe(base);
    for (const changed of [
      [
        file("b"),
        file("a", "b".repeat(64)),
        { path: "l", type: "symlink" as const, target: "a" },
      ],
      [
        file("b"),
        file("a", undefined, true),
        { path: "l", type: "symlink" as const, target: "a" },
      ],
      [
        file("b"),
        file("a"),
        { path: "l", type: "symlink" as const, target: "b" },
      ],
      [file("b"), file("a")],
      [
        file("b"),
        file("A"),
        { path: "l", type: "symlink" as const, target: "a" },
      ],
    ])
      expect(await treeDigest(changed)).not.toBe(base);
  });

  it("is a fixed function of its input", async () => {
    // The definition is fixed: changing it would fail every pending apply.
    const known = await treeDigest([file("main.tf", "0".repeat(64))]);
    const bytes = new TextEncoder().encode(
      `seifert-tree-v1\n${JSON.stringify(["main.tf", "f", "0".repeat(64), false])}\n`,
    );
    const expected = new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes),
    );
    expect(known).toBe(
      `sha256:${[...expected].map((b) => b.toString(16).padStart(2, "0")).join("")}`,
    );
  });

  it("refuses duplicates and malformed hashes", async () => {
    await expect(treeDigest([file("a"), file("a")])).rejects.toThrow(
      /duplicate/,
    );
    await expect(treeDigest([file("a", "xyz")])).rejects.toThrow(/malformed/);
  });
});

describe("bounded bodies", () => {
  const stream = (...chunks: number[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const size of chunks) controller.enqueue(new Uint8Array(size));
        controller.close();
      },
    });
  const drain = async (body: ReadableStream<Uint8Array>) => {
    let total = 0;
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>)
      total += chunk.byteLength;
    return total;
  };

  it("passes a body within the limit", async () => {
    expect(await drain(boundedBody(stream(3, 4), 7, 7))).toBe(7);
  });

  it("refuses an oversize declaration before reading", () => {
    expect(() => boundedBody(stream(1), 7, 8)).toThrow(
      expect.objectContaining({ code: "too-large" }),
    );
  });

  it("errors once the body passes the limit or ends short", async () => {
    await expect(drain(boundedBody(stream(4, 4), 7))).rejects.toBeInstanceOf(
      SourceError,
    );
    await expect(drain(boundedBody(stream(4, 4), 7))).rejects.toMatchObject({
      code: "too-large",
    });
    await expect(drain(boundedBody(stream(3), 7, 5))).rejects.toMatchObject({
      code: "corrupt",
    });
  });
});
