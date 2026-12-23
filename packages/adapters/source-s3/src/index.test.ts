import {
  deriveAccess,
  type PinnedS3Source,
  parseStackSource,
  type SourceError,
  type StackSource,
  validateDeployment,
} from "@moriyoshi/seifert-core";
import {
  exampleDeployment,
  runSourceContract,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { create, s3Source } from "./index.js";
import { type FakeBucket, fakeS3 } from "./test-support/fake-s3.js";

const ARCHIVE = new Uint8Array([0x1f, 0x8b, 8, 0, 9, 9, 9, 9]);
const V1 = "3HL4kqtJlcpXroDTDmJ+rmSpXd3dIbrHY";
const V2 = "Ve2.ab_cd-ef";

const stackOf = (raw: Record<string, unknown> = {}): StackSource => {
  const parsed = parseStackSource(
    { type: "s3", bucket: "infra-src", key: "prod/network.tar.gz", ...raw },
    "source",
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.source;
};

function world(
  buckets: Record<string, FakeBucket> = {
    "infra-src": {
      versioning: "Enabled",
      objects: {
        "prod/network.tar.gz": [
          { versionId: V1, body: ARCHIVE },
          { versionId: V2, body: new Uint8Array([0x1f, 0x8b, 1]) },
        ],
        "prod/legacy.tar.gz": [{ versionId: "null", body: ARCHIVE }],
        "prod/gone.tar.gz": [
          { versionId: V1, body: ARCHIVE },
          { versionId: V2, deleteMarker: true },
        ],
      },
    },
    "plain-src": {
      objects: { "prod/x.tar.gz": [{ versionId: "null", body: ARCHIVE }] },
    },
  },
  maxArchiveBytes?: number,
) {
  const s3 = fakeS3(buckets);
  const source = create(
    {
      region: "ap-northeast-1",
      locations: [
        { bucket: "infra-src", prefix: "prod/" },
        { bucket: "plain-src", prefix: "prod/" },
      ],
      ...(maxArchiveBytes ? { maxArchiveBytes } : {}),
    },
    {
      fetch: s3.fetch,
      credentials: () => ({
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      }),
    },
  );
  return { s3, source };
}

async function refusal(promise: Promise<unknown>): Promise<SourceError> {
  try {
    await promise;
  } catch (error) {
    return error as SourceError;
  }
  throw new Error("expected a refusal");
}

runSourceContract("source-s3", () => {
  const w = world(undefined, 1024);
  return {
    source: w.source,
    stack: stackOf(),
    request: { versionId: V1 },
    version: V1,
    archive: ARCHIVE,
    missing: { versionId: "nope" },
    malformed: { ref: "refs/heads/main" },
    unpinned: [{ versionId: "null" }, { versionId: "" }, { key: "prod/" }],
    otherKind: (() => {
      const parsed = parseStackSource(
        { type: "github", repoId: 1, repo: "o/r" },
        "s",
      );
      if (!parsed.ok) throw new Error("fixture");
      return parsed.source;
    })(),
    requests: () => w.s3.calls.length,
    oversize: () => {
      w.s3.state.oversize = true;
    },
  };
});

describe("source-s3", () => {
  it("pins the current version when the request names none", async () => {
    const { source } = world();
    expect(await source.resolve(stackOf(), {})).toMatchObject({
      kind: "s3",
      bucket: "infra-src",
      key: "prod/network.tar.gz",
      versionId: V2,
    });
  });

  it("refuses a bucket without versioning, and an object without a version ID", async () => {
    const { source } = world();
    expect(
      await refusal(
        source.resolve(
          stackOf({ bucket: "plain-src", key: "prod/x.tar.gz" }),
          {},
        ),
      ),
    ).toMatchObject({ code: "invalid", path: "source.bucket" });
    expect(
      await refusal(source.resolve(stackOf({ key: "prod/legacy.tar.gz" }), {})),
    ).toMatchObject({ code: "invalid", path: "source.key" });
    const suspended = world({
      "infra-src": {
        versioning: "Suspended",
        objects: { "prod/network.tar.gz": [{ versionId: V1, body: ARCHIVE }] },
      },
    });
    expect(
      await refusal(suspended.source.resolve(stackOf(), {})),
    ).toMatchObject({ code: "invalid", message: /suspended/ });
  });

  it("treats a deleted object as missing, while its old versions stay pinnable", async () => {
    const { source } = world();
    expect(
      await refusal(source.resolve(stackOf({ key: "prod/gone.tar.gz" }), {})),
    ).toMatchObject({ code: "not-found" });
    expect(
      await source.resolve(stackOf({ key: "prod/gone.tar.gz" }), {
        versionId: V1,
      }),
    ).toMatchObject({ versionId: V1 });
  });

  it("refuses keys outside the selection's locations, before asking S3", async () => {
    const { s3, source } = world();
    expect(
      await refusal(source.resolve(stackOf({ key: "dev/network.tar.gz" }), {})),
    ).toMatchObject({ code: "not-allowed", path: "source.key" });
    const pinned = (await source.resolve(stackOf(), {})) as PinnedS3Source;
    const before = s3.calls.length;
    expect(
      await refusal(
        source.fetch({ ...pinned, key: "dev/network.tar.gz" }, null),
      ),
    ).toMatchObject({ code: "denied" });
    expect(s3.calls.length).toBe(before);
  });

  it("fetches the pinned version only, and checks S3 answered with it", async () => {
    const { s3, source } = world();
    const pinned = await source.resolve(stackOf(), { versionId: V1 });
    expect(await source.mint(pinned)).toBeNull();
    const archive = await source.fetch(pinned, null);
    expect(archive.stripTopLevel).toBe(false);
    expect(
      new Uint8Array(await new Response(archive.body).arrayBuffer()),
    ).toEqual(ARCHIVE);
    const get = s3.calls.at(-1);
    expect(get?.method).toBe("GET");
    expect(new URL(get?.url ?? "").searchParams.get("versionId")).toBe(V1);
    s3.state.wrongVersion = true;
    expect(await refusal(source.fetch(pinned, null))).toMatchObject({
      code: "corrupt",
    });
  });

  it("refuses an archive over the limit at resolve time", async () => {
    const { source } = world(undefined, 1024);
    const big = world(
      {
        "infra-src": {
          versioning: "Enabled",
          objects: {
            "prod/network.tar.gz": [
              { versionId: V1, body: new Uint8Array(2048) },
            ],
          },
        },
      },
      1024,
    );
    await expect(source.resolve(stackOf(), {})).resolves.toBeDefined();
    expect(await refusal(big.source.resolve(stackOf(), {}))).toMatchObject({
      code: "too-large",
    });
  });

  it("validates in a deployment: mint needs no policy, resolve and fetch read the locations", () => {
    const deployment = exampleDeployment();
    deployment.sources = {
      s3: s3Source({ locations: [{ bucket: "infra-src", prefix: "prod/" }] }),
    };
    expect(validateDeployment(deployment)).toEqual([]);
    const grants = deriveAccess(deployment).grants.filter(
      (g) => g.selection === "source-s3",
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
      "runner:fetch:policy",
      "shared:mint:none",
    ]);
  });

  it("refuses malformed locations", () => {
    expect(() =>
      s3Source({ locations: [{ bucket: "infra-src", prefix: "prod" }] }),
    ).toThrow();
    expect(() => s3Source({ locations: [] })).toThrow();
  });
});
