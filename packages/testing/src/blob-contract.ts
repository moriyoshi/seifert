import {
  BlobError,
  type BlobStore,
  jobBlobKey,
  planBlobKey,
  sha256Hex,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";

/**
 * The `Blob` port contract (ARCHITECTURE.md, "Ports"; `core/blob.ts`). A fixture is a
 * `BlobStore` over a fake or temporary backend whose `maxObjectBytes` is `limit`.
 */
export interface BlobFixture {
  blob: BlobStore;
  /** The adapter's `maxObjectBytes` in this fixture (small, so the bound is testable). */
  limit: number;
  /** Whether the backend keeps versions (`version` set on writes, readable by version). */
  versioned: boolean;
  /** Backend requests so far (0 for a backend without requests). */
  requests(): number;
  dispose?: () => Promise<void> | void;
}

const bytes = (text: string) => new TextEncoder().encode(text);

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function drain(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer());
}

function present<T>(value: T | null | undefined): T {
  expect(value).toBeDefined();
  expect(value).not.toBeNull();
  return value as T;
}

async function blobError(promise: Promise<unknown>): Promise<BlobError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BlobError);
    return error as BlobError;
  }
  throw new Error("expected a BlobError");
}

export function runBlobContract(
  name: string,
  makeFixture: () => BlobFixture | Promise<BlobFixture>,
): void {
  const withFixture =
    (body: (fixture: BlobFixture) => Promise<void>) => async () => {
      const fixture = await makeFixture();
      try {
        await body(fixture);
      } finally {
        await fixture.dispose?.();
      }
    };

  describe(`Blob contract: ${name}`, () => {
    it(
      "writes bytes and streams, and reads them back with their size, type and SHA-256",
      withFixture(async ({ blob }) => {
        const plan = planBlobKey("plan-1", "plan.json");
        const written = await blob.put(plan, bytes('{"a":1}'), {
          contentType: "application/json",
        });
        expect(written).toMatchObject({
          key: plan,
          size: 7,
          contentType: "application/json",
          sha256: await sha256Hex(bytes('{"a":1}')),
        });
        const log = jobBlobKey("job-1", "terraform.log");
        await blob.put(log, streamOf(bytes("line 1\n"), bytes("line 2\n")), {
          contentType: "text/plain; charset=utf-8",
        });
        const read = await blob.get(log, { maxBytes: 1024 });
        expect(read).not.toBeNull();
        expect(read).toMatchObject({
          key: log,
          size: 14,
          contentType: "text/plain; charset=utf-8",
          sha256: await sha256Hex(bytes("line 1\nline 2\n")),
        });
        expect(new TextDecoder().decode(await drain(present(read).body))).toBe(
          "line 1\nline 2\n",
        );
        const head = await blob.head(plan);
        expect(head).toMatchObject({
          key: plan,
          size: 7,
          sha256: written.sha256,
        });
        const empty = jobBlobKey("job-1", "empty");
        await blob.put(empty, new Uint8Array(), { contentType: "text/plain" });
        expect(
          await drain(present(await blob.get(empty, { maxBytes: 0 })).body),
        ).toEqual(new Uint8Array());
      }),
    );

    it(
      "answers null for a missing key",
      withFixture(async ({ blob }) => {
        expect(
          await blob.get(jobBlobKey("job-9", "nothing"), { maxBytes: 10 }),
        ).toBeNull();
        expect(await blob.head(planBlobKey("plan-9", "plan.bin"))).toBeNull();
      }),
    );

    it(
      "replaces an object on a second write, and keeps the old version when versioned",
      withFixture(async ({ blob, versioned }) => {
        const key = planBlobKey("plan-2", "plan.bin");
        const first = await blob.put(key, bytes("one"), {
          contentType: "application/octet-stream",
        });
        const second = await blob.put(key, bytes("two!"), {
          contentType: "application/octet-stream",
        });
        expect(
          await drain(present(await blob.get(key, { maxBytes: 10 })).body),
        ).toEqual(bytes("two!"));
        if (versioned) {
          expect(first.version).toBeTruthy();
          expect(second.version).toBeTruthy();
          expect(second.version).not.toBe(first.version);
          const old = await blob.get(key, {
            maxBytes: 10,
            version: present(first.version),
          });
          expect(old?.version).toBe(first.version);
          expect(await drain(present(old).body)).toEqual(bytes("one"));
        }
      }),
    );

    it(
      "refuses keys outside plans/<id>/<name> and jobs/<id>/<name>, before the backend",
      withFixture(async (f) => {
        const before = f.requests();
        for (const key of [
          "plans/plan-1",
          "plans/plan-1/a/b",
          "jobs/../x/y",
          "other/job-1/x",
          "/jobs/job-1/x",
          "jobs/job-1/.hidden",
          "jobs/job-1/",
          "jobs//x",
          "",
        ]) {
          expect(
            (
              await blobError(
                f.blob.put(key, bytes("x"), { contentType: "text/plain" }),
              )
            ).code,
          ).toBe("invalid");
          expect((await blobError(f.blob.get(key, { maxBytes: 1 }))).code).toBe(
            "invalid",
          );
          expect((await blobError(f.blob.head(key))).code).toBe("invalid");
        }
        expect(
          (
            await blobError(
              f.blob.put(jobBlobKey("job-1", "x"), bytes("x"), {
                contentType: "not a type",
              }),
            )
          ).code,
        ).toBe("invalid");
        expect(f.requests()).toBe(before);
      }),
    );

    it(
      "bounds writes by the adapter's limit and reads by the caller's",
      withFixture(async (f) => {
        const key = jobBlobKey("job-3", "result.json");
        const before = f.requests();
        expect(
          (
            await blobError(
              f.blob.put(key, new Uint8Array(f.limit + 1), {
                contentType: "application/json",
              }),
            )
          ).code,
        ).toBe("too-large");
        expect(
          (
            await blobError(
              f.blob.put(
                key,
                streamOf(new Uint8Array(f.limit), new Uint8Array(1)),
                { contentType: "application/json" },
              ),
            )
          ).code,
        ).toBe("too-large");
        expect(f.requests()).toBe(before);
        expect(await f.blob.head(key)).toBeNull();
        await f.blob.put(key, new Uint8Array(f.limit).fill(1), {
          contentType: "application/json",
        });
        const refused = await blobError(
          f.blob.get(key, { maxBytes: f.limit - 1 }),
        );
        expect(refused.code).toBe("too-large");
        const read = await f.blob.get(key, { maxBytes: f.limit });
        expect((await drain(present(read).body)).byteLength).toBe(f.limit);
      }),
    );
  });
}
