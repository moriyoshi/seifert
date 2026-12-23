import { describe, expect, it } from "vitest";
import {
  BlobError,
  boundedBlobBody,
  jobBlobKey,
  parseBlobKey,
  planBlobKey,
  readBounded,
} from "./blob.js";

const stream = (...chunks: number[][]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });

describe("blob keys", () => {
  it("builds and parses the two per-plan and per-job layouts only", () => {
    expect(planBlobKey("plan-1", "plan.bin")).toBe("plans/plan-1/plan.bin");
    expect(jobBlobKey("job-1", "log.txt")).toBe("jobs/job-1/log.txt");
    expect(parseBlobKey("jobs/job-1/log.txt")).toEqual({
      prefix: "jobs",
      id: "job-1",
      name: "log.txt",
    });
    for (const [id, name] of [
      ["..", "x"],
      ["a/b", "x"],
      ["job-1", "../x"],
      ["job-1", ".x"],
      ["job-1", "a/b"],
    ] as const)
      expect(() => jobBlobKey(id, name)).toThrow(BlobError);
    for (const key of ["jobs/job-1", "plans/p/a/b", "x/p/a", "jobs/.x/a"])
      expect(() => parseBlobKey(key)).toThrow(BlobError);
  });
});

describe("bounded bodies", () => {
  it("reads up to the bound and refuses past it", async () => {
    expect(await readBounded(stream([1, 2], [3]), 3)).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    await expect(readBounded(stream([1, 2], [3]), 2)).rejects.toMatchObject({
      code: "too-large",
    });
    await expect(readBounded(new Uint8Array(3), 2)).rejects.toMatchObject({
      code: "too-large",
    });
  });

  it("checks a declared size against the bound and the body", async () => {
    expect(() => boundedBlobBody(stream([1]), 1, 2)).toThrow(BlobError);
    await expect(
      new Response(boundedBlobBody(stream([1]), 5, 2)).arrayBuffer(),
    ).rejects.toMatchObject({
      code: "corrupt",
    });
    await expect(
      new Response(boundedBlobBody(stream([1, 2, 3]), 2)).arrayBuffer(),
    ).rejects.toMatchObject({
      code: "too-large",
    });
  });
});
