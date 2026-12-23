import {
  deriveAccess,
  jobBlobKey,
  planBlobKey,
  validateDeployment,
} from "@moriyoshi/seifert-core";
import { exampleDeployment, runBlobContract } from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { create, s3Blob } from "./index.js";
import { fakeS3 } from "./test-support/fake-s3.js";

const credentials = () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
});
function world(maxObjectBytes = 2048) {
  const s3 = fakeS3("seifert-blob");
  const blob = create(
    { bucket: "seifert-blob", region: "ap-northeast-1", maxObjectBytes },
    { fetch: s3.fetch, credentials },
  );
  return { s3, blob };
}

runBlobContract("blob-s3", () => {
  const { s3, blob } = world();
  return {
    blob,
    limit: 2048,
    versioned: true,
    requests: () => s3.calls.length,
  };
});

describe("blob-s3", () => {
  it("uploads with a SHA-256 checksum S3 verifies, and the digest as metadata", async () => {
    const { s3, blob } = world();
    const key = planBlobKey("plan-1", "plan.bin");
    const written = await blob.put(key, new Uint8Array([1, 2, 3]), {
      contentType: "application/octet-stream",
    });
    const stored = s3.objects.get(key)?.at(-1);
    expect(stored?.headers["x-amz-meta-seifert-sha256"]).toBe(written.sha256);
    expect(s3.calls.at(-1)).toMatchObject({
      method: "PUT",
      url: "https://seifert-blob.s3.ap-northeast-1.amazonaws.com/plans/plan-1/plan.bin",
    });
  });

  it("refuses an object Seifert did not write, and maps S3 refusals", async () => {
    const { s3, blob } = world();
    const key = jobBlobKey("job-1", "foreign");
    s3.objects.set(key, [
      {
        versionId: "v0",
        body: new Uint8Array([1]),
        headers: { "content-type": "text/plain" },
      },
    ]);
    await expect(blob.get(key, { maxBytes: 10 })).rejects.toMatchObject({
      code: "corrupt",
    });
    s3.state.denyAll = true;
    await expect(blob.head(key)).rejects.toMatchObject({ code: "denied" });
    await expect(
      blob.put(key, new Uint8Array([1]), { contentType: "text/plain" }),
    ).rejects.toMatchObject({ code: "denied" });
  });

  it("validates in a deployment: the runner holds only the tag-scoped capabilities", () => {
    const deployment = exampleDeployment();
    deployment.blob = s3Blob({ noncurrentVersionRetentionDays: { plans: 2 } });
    expect(validateDeployment(deployment)).toEqual([]);
    const grants = deriveAccess(deployment).grants.filter(
      (g) => g.selection === "blob",
    );
    expect(grants.map((g) => `${g.functionId}:${g.capability}`).sort()).toEqual(
      [
        "api:read",
        "dashboard:read",
        "runner:job-read",
        "runner:job-write",
        "shared:read",
      ],
    );
    expect(
      s3Blob({ noncurrentVersionRetentionDays: { jobs: 7 } }).infra.inputs(
        { noncurrentVersionRetentionDays: { jobs: 7 } },
        { functions: [] },
      ),
    ).toMatchObject({ noncurrent_version_retention_days: { jobs: 7 } });
    expect(() =>
      s3Blob({ noncurrentVersionRetentionDays: { plans: 0 } }),
    ).toThrow();
  });
});
