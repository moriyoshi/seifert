import {
  createBucket,
  runBlobContract,
  uniqueName,
  WINTERBAUME_REGION,
  winterbaumeCredentials,
  winterbaumeEndpoint,
} from "@moriyoshi/seifert-testing";
import { describe } from "vitest";
import { create } from "./index.js";

/**
 * Opt-in: `SEIFERT_TEST_WINTERBAUME=http://127.0.0.1:<port>` runs the Blob contract against
 * winterbaume's S3 (a versioned bucket per fixture, as the module makes it). Skipped otherwise.
 */
const endpoint = winterbaumeEndpoint(process.env.SEIFERT_TEST_WINTERBAUME);

describe.skipIf(!endpoint)("blob-s3 against winterbaume", () => {
  let requests = 0;
  const counted: typeof fetch = (input, init) => {
    requests += 1;
    return fetch(input, init);
  };
  runBlobContract("blob-s3 (winterbaume)", async () => {
    const bucket = uniqueName("seifert-blob");
    await createBucket(endpoint as string, bucket, { versioned: true });
    return {
      blob: create(
        {
          bucket,
          region: WINTERBAUME_REGION,
          endpoint: `${endpoint}/`,
          forcePathStyle: true,
          maxObjectBytes: 2048,
        },
        { fetch: counted, credentials: winterbaumeCredentials },
      ),
      limit: 2048,
      versioned: true,
      requests: () => requests,
    };
  });
});
