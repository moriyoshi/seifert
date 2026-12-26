import {
  createBucket,
  getObject,
  runAuditArchiveContract,
  uniqueName,
  WINTERBAUME_REGION,
  winterbaumeCredentials,
  winterbaumeEndpoint,
} from "@moriyoshi/seifert-testing";
import { describe } from "vitest";
import { create } from "./index.js";

/**
 * Opt-in: `SEIFERT_TEST_WINTERBAUME=http://127.0.0.1:<port>` runs the AuditArchive contract
 * against winterbaume's S3, on a bucket with Object Lock (compliance) as the module makes it.
 */
const endpoint = winterbaumeEndpoint(process.env.SEIFERT_TEST_WINTERBAUME);

describe.skipIf(!endpoint)("audit-s3 against winterbaume", () => {
  runAuditArchiveContract("audit-s3 (winterbaume)", async () => {
    const bucket = uniqueName("seifert-audit");
    await createBucket(endpoint as string, bucket, { objectLock: true });
    return {
      archive: create(
        {
          bucket,
          region: WINTERBAUME_REGION,
          endpoint: endpoint as string,
          forcePathStyle: true,
        },
        { credentials: winterbaumeCredentials },
      ),
      read: (key) => getObject(endpoint as string, bucket, key),
    };
  });
});
