import {
  createKmsKey,
  runVaultContract,
  winterbaumeCredentials,
  winterbaumeEndpoint,
} from "@moriyoshi/seifert-testing";
import { describe } from "vitest";
import { create } from "./index.js";

/**
 * Opt-in: `SEIFERT_TEST_WINTERBAUME=http://127.0.0.1:<port>` runs the Vault contract against
 * winterbaume's KMS: a symmetric key for the data keys and an HMAC_256 key for the MACs, per vault.
 */
const endpoint = winterbaumeEndpoint(process.env.SEIFERT_TEST_WINTERBAUME);

describe.skipIf(!endpoint)("vault-kms against winterbaume", () => {
  let requests = 0;
  const counted: typeof fetch = (input, init) => {
    requests += 1;
    return fetch(input, init);
  };
  const vault = async () =>
    create(
      {
        keyId: await createKmsKey(endpoint as string, "SYMMETRIC_DEFAULT"),
        macKeyId: await createKmsKey(endpoint as string, "HMAC_256"),
        endpoint: endpoint as string,
      },
      { fetch: counted, credentials: winterbaumeCredentials },
    );
  runVaultContract("vault-kms (winterbaume)", async () => ({
    vault: await vault(),
    other: await vault(),
    requests: () => requests,
  }));
});
