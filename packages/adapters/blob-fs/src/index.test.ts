import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobBlobKey, validateDeployment } from "@moriyoshi/seifert-core";
import { exampleDeployment, runBlobContract } from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { create, fsBlob } from "./index.js";

const temporary = () => mkdtemp(join(tmpdir(), "seifert-blob-fs-"));

runBlobContract("blob-fs", async () => {
  const root = await temporary();
  return {
    blob: create({ root, maxObjectBytes: 2048 }),
    limit: 2048,
    versioned: false,
    requests: () => 0,
    dispose: () => rm(root, { recursive: true, force: true }),
  };
});

describe("blob-fs", () => {
  it("keeps data and metadata apart, and leaves no temporary files", async () => {
    const root = await temporary();
    try {
      const blob = create({ root });
      await blob.put(jobBlobKey("job-1", "a.json"), new Uint8Array([1]), {
        contentType: "application/json",
      });
      expect(await readdir(join(root, "data", "jobs", "job-1"))).toEqual([
        "a.json",
      ]);
      expect(await readdir(join(root, "meta", "jobs", "job-1"))).toEqual([
        "a.json.json",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports data that does not match its metadata as corrupt", async () => {
    const root = await temporary();
    try {
      const blob = create({ root });
      const key = jobBlobKey("job-1", "a.json");
      await blob.put(key, new Uint8Array([1, 2]), {
        contentType: "application/json",
      });
      await writeFile(join(root, "data", "jobs", "job-1", "a.json"), "xyz");
      await expect(blob.get(key, { maxBytes: 10 })).rejects.toMatchObject({
        code: "corrupt",
      });
      await expect(
        blob.get(key, { maxBytes: 10, version: "v" }),
      ).rejects.toMatchObject({
        code: "invalid",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a relative root and a platform without a shared host", () => {
    expect(() => create({ root: "relative/dir" })).toThrow(/absolute/);
    const deployment = exampleDeployment();
    deployment.blob = fsBlob({ root: "/var/lib/seifert/blob" });
    expect(validateDeployment(deployment)).toEqual(
      expect.arrayContaining([
        {
          path: "blob.manifest.requires",
          message: "Platform does not provide writable-filesystem",
        },
      ]),
    );
  });
});
