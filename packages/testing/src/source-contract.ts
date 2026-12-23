import {
  type PinnedSource,
  parsePinnedSource,
  pinnedVersion,
  type Source,
  SourceError,
  type SourceRequest,
  type StackSource,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";

/**
 * The `Source` port contract (ARCHITECTURE.md, "Ports"): `resolve` returns an immutable reference
 * and `fetch` refuses anything else, before it talks to the backend. A fixture is a `Source` over a
 * fake backend (a fake `fetch`), with one stack, a request that resolves, and the archive the
 * backend holds for it.
 */
export interface SourceFixture {
  source: Source;
  stack: StackSource;
  /** Resolves to `version`. */
  request: SourceRequest;
  /** The immutable version `request` pins (commit SHA, S3 version ID). */
  version: string;
  /** The archive bytes the backend serves for `version`. */
  archive: Uint8Array;
  /** Well-formed, but names nothing the backend has. */
  missing: SourceRequest;
  /** Malformed for this kind (refused before the backend is asked). */
  malformed: SourceRequest;
  /** Field overrides that make a pinned source mutable or malformed (`{ sha: "main" }`). */
  unpinned: Record<string, unknown>[];
  /** A stack of the other kind. */
  otherKind: StackSource;
  /** Backend requests made so far. */
  requests(): number;
  /** Make the backend serve an archive over the adapter's limit from now on. */
  oversize(): void;
  dispose?: () => Promise<void> | void;
}

async function drain(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function sourceError(promise: Promise<unknown>): Promise<SourceError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SourceError);
    return error as SourceError;
  }
  throw new Error("expected a SourceError");
}

export function runSourceContract(
  name: string,
  makeFixture: () => SourceFixture | Promise<SourceFixture>,
): void {
  const withFixture =
    (body: (fixture: SourceFixture) => Promise<void>) => async () => {
      const fixture = await makeFixture();
      try {
        await body(fixture);
      } finally {
        await fixture.dispose?.();
      }
    };

  describe(`Source contract: ${name}`, () => {
    it(
      "resolves a request to an immutable version of the stack's source",
      withFixture(async (f) => {
        expect(f.source.kind).toBe(f.stack.kind);
        const pinned = await f.source.resolve(f.stack, f.request);
        const parsed = parsePinnedSource(pinned);
        expect(parsed.ok).toBe(true);
        expect(pinned).toMatchObject({
          kind: f.stack.kind,
          type: f.stack.type,
          path: f.stack.path,
          scope: f.stack.scope,
        });
        expect(pinnedVersion(pinned)).toBe(f.version);
        expect(pinned.digest).toBeUndefined();
        expect(await f.source.resolve(f.stack, f.request)).toEqual(pinned);
      }),
    );

    it(
      "refuses a malformed request before asking the backend",
      withFixture(async (f) => {
        const before = f.requests();
        expect(
          (await sourceError(f.source.resolve(f.stack, f.malformed))).code,
        ).toBe("invalid");
        expect(
          (await sourceError(f.source.resolve(f.otherKind, f.request))).code,
        ).toBe("invalid");
        expect(f.requests()).toBe(before);
      }),
    );

    it(
      "reports a version that does not exist as not-found",
      withFixture(async (f) => {
        expect(
          (await sourceError(f.source.resolve(f.stack, f.missing))).code,
        ).toBe("not-found");
      }),
    );

    it(
      "mints short-lived access for the runner, or none",
      withFixture(async (f) => {
        const pinned = await f.source.resolve(f.stack, f.request);
        const access = await f.source.mint(pinned);
        if (access !== null) {
          expect(access.token.length).toBeGreaterThan(8);
          expect(access.expiresAt).toBeGreaterThan(Date.now());
        }
      }),
    );

    it(
      "fetches the pinned version's archive",
      withFixture(async (f) => {
        const pinned = await f.source.resolve(f.stack, f.request);
        const archive = await f.source.fetch(
          pinned,
          await f.source.mint(pinned),
        );
        expect(archive.format).toBe("tar.gz");
        expect(typeof archive.stripTopLevel).toBe("boolean");
        expect(await drain(archive.body)).toEqual(f.archive);
      }),
    );

    it(
      "refuses to fetch anything that is not pinned, without asking the backend",
      withFixture(async (f) => {
        const pinned = await f.source.resolve(f.stack, f.request);
        const access = await f.source.mint(pinned);
        const before = f.requests();
        for (const override of f.unpinned) {
          const tampered = {
            ...pinned,
            ...override,
          } as unknown as PinnedSource;
          expect(
            (await sourceError(f.source.fetch(tampered, access))).code,
          ).toBe("not-pinned");
        }
        const { [pinned.kind === "github" ? "sha" : "versionId"]: _, ...bare } =
          pinned as Record<string, unknown>;
        expect(
          (
            await sourceError(
              f.source.fetch(bare as unknown as PinnedSource, access),
            )
          ).code,
        ).toBe("not-pinned");
        expect(f.requests()).toBe(before);
      }),
    );

    it(
      "refuses a pinned source of another kind",
      withFixture(async (f) => {
        const other: PinnedSource =
          f.stack.kind === "github"
            ? {
                kind: "s3",
                type: "s3",
                bucket: "other-bucket",
                key: "x.tar.gz",
                versionId: "v1",
                path: ".",
                scope: ".",
              }
            : {
                kind: "github",
                type: "github",
                repoId: 1,
                repo: "o/r",
                ref: "refs/heads/main",
                sha: "0".repeat(40),
                path: ".",
                scope: ".",
              };
        const before = f.requests();
        expect((await sourceError(f.source.fetch(other, null))).code).toBe(
          "invalid",
        );
        expect(f.requests()).toBe(before);
      }),
    );

    it(
      "bounds the archive it returns",
      withFixture(async (f) => {
        const pinned = await f.source.resolve(f.stack, f.request);
        const access = await f.source.mint(pinned);
        f.oversize();
        const error = await sourceError(
          (async () => drain((await f.source.fetch(pinned, access)).body))(),
        );
        expect(error.code).toBe("too-large");
      }),
    );
  });
}
