import { parseStackSource, type StackSource } from "@moriyoshi/seifert-core";
import {
  createBucket,
  putObject,
  runSourceContract,
  uniqueName,
  WINTERBAUME_REGION,
  winterbaumeCredentials,
  winterbaumeEndpoint,
} from "@moriyoshi/seifert-testing";
import { describe } from "vitest";
import { create } from "./index.js";

/**
 * Opt-in: `SEIFERT_TEST_WINTERBAUME=http://127.0.0.1:<port>` runs the Source contract against
 * winterbaume's S3: a versioned bucket with two versions of the archive, the first pinned. A real
 * version cannot change, so `oversize` pads the emulator's answers past the adapter's limit.
 */
const endpoint = winterbaumeEndpoint(process.env.SEIFERT_TEST_WINTERBAUME);
const ARCHIVE = new Uint8Array([0x1f, 0x8b, 8, 0, 9, 9, 9, 9]);
const LIMIT = 1024;

const stackOf = (raw: Record<string, unknown>): StackSource => {
  const parsed = parseStackSource({ type: "s3", ...raw }, "source");
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.source;
};

describe.skipIf(!endpoint)("source-s3 against winterbaume", () => {
  runSourceContract("source-s3 (winterbaume)", async () => {
    const bucket = uniqueName("seifert-src");
    await createBucket(endpoint as string, bucket, { versioned: true });
    const key = "prod/network.tar.gz";
    const version = (await putObject(
      endpoint as string,
      bucket,
      key,
      ARCHIVE,
    )) as string;
    await putObject(
      endpoint as string,
      bucket,
      key,
      new Uint8Array([0x1f, 0x8b, 1]),
    );
    let requests = 0;
    let oversize = false;
    const backend: typeof fetch = async (input, init) => {
      requests += 1;
      const response = await fetch(input, init);
      if (!oversize || (init?.method ?? "GET") !== "GET") return response;
      await response.arrayBuffer();
      return new Response(new Uint8Array(LIMIT * 4), {
        status: response.status,
        headers: response.headers,
      });
    };
    return {
      source: create(
        {
          region: WINTERBAUME_REGION,
          endpoint: endpoint as string,
          forcePathStyle: true,
          locations: [{ bucket, prefix: "prod/" }],
          maxArchiveBytes: LIMIT,
        },
        { fetch: backend, credentials: winterbaumeCredentials },
      ),
      stack: stackOf({ bucket, key }),
      request: { versionId: version },
      version,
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
      requests: () => requests,
      oversize: () => {
        oversize = true;
      },
    };
  });
});
