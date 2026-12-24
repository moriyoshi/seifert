import { validateDeployment } from "@moriyoshi/seifert-core";
import {
  exampleDeployment,
  runAuditArchiveContract,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { auditS3, create } from "./index.js";

/** A fake S3 that honours `If-None-Match: *` and records the checksum header. */
function fakeS3() {
  const objects = new Map<string, string>();
  const headers: Headers[] = [];
  const fetchImpl = (async (url: URL | string, init: RequestInit) => {
    const key = new URL(String(url)).pathname.replace(/^\/audit-bucket\//, "");
    const h = new Headers(init.headers);
    headers.push(h);
    if (h.get("if-none-match") === "*" && objects.has(key))
      return new Response("", {
        status: 412,
        headers: { "x-amz-error-code": "PreconditionFailed" },
      });
    objects.set(key, new TextDecoder().decode(init.body as Uint8Array));
    return new Response("", { status: 200 });
  }) as typeof fetch;
  return { objects, headers, fetch: fetchImpl };
}

const credentials = () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "x",
});

runAuditArchiveContract("audit-s3", () => {
  const s3 = fakeS3();
  return {
    archive: create(
      {
        bucket: "audit-bucket",
        region: "ap-northeast-1",
        endpoint: "https://s3.example",
        forcePathStyle: true,
      },
      { fetch: s3.fetch, credentials },
    ),
    read: async (key) => s3.objects.get(key),
  };
});

describe("audit-s3", () => {
  it("writes conditionally with a SHA-256 checksum", async () => {
    const s3 = fakeS3();
    const archive = create(
      {
        bucket: "audit-bucket",
        region: "ap-northeast-1",
        endpoint: "https://s3.example",
        forcePathStyle: true,
      },
      { fetch: s3.fetch, credentials },
    );
    await archive.putOnce(
      "audit/net/000000000000001-e1.json",
      new TextEncoder().encode("{}\n"),
    );
    expect(s3.headers[0]?.get("if-none-match")).toBe("*");
    expect(s3.headers[0]?.get("x-amz-checksum-sha256")).toMatch(
      /^[A-Za-z0-9+/]{43}=$/,
    );
  });

  it("validates in the example deployment", () => {
    const deployment = exampleDeployment();
    deployment.audit = auditS3();
    expect(validateDeployment(deployment)).toEqual([]);
  });
});
