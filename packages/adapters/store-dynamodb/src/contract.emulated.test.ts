// Adapted from errtraq (https://github.com/moriyoshi/errtraq) packages/adapters/store-dynamodb/src/contract.emulated.test.ts
// and scripts/aws-emulated/shapes.mjs (the table shape read from the HCL) at
// 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { signAwsRequest } from "@moriyoshi/seifert-aws-signing";
import { storeContract } from "@moriyoshi/seifert-testing";
import { describe } from "vitest";
import { create } from "./index.js";
import { TTL_ATTRIBUTE } from "./store.js";

/**
 * Opt-in: `SEIFERT_DYNAMO_EMULATOR=http://127.0.0.1:<port> pnpm test` runs the whole Store
 * contract, the concurrency scenario included, against DynamoDB Local or another emulator on
 * loopback. Without the variable the suite is skipped.
 */
const endpoint = process.env.SEIFERT_DYNAMO_EMULATOR;
if (
  endpoint &&
  (new URL(endpoint).hostname !== "127.0.0.1" ||
    new URL(endpoint).origin !== endpoint)
)
  throw new Error(
    "The DynamoDB emulator must be a loopback origin (http://127.0.0.1:<port>)",
  );
const environment = {
  AWS_ACCESS_KEY_ID: "emulator",
  AWS_SECRET_ACCESS_KEY: "emulator",
};

/** The table shape, read from the HCL module so the test cannot drift from what Terraform makes. */
async function tableShape(): Promise<Record<string, unknown>> {
  const source = await readFile(
    new URL("../../../../infra/modules/aws/dynamodb/main.tf", import.meta.url),
    "utf8",
  );
  const capture = (expression: RegExp) => {
    const match = source.match(expression);
    if (!match?.[1])
      throw new Error(`Unsupported DynamoDB module shape: ${expression}`);
    return match[1];
  };
  const pk = capture(/hash_key\s*=\s*"([^"]+)"/);
  const sk = capture(/range_key\s*=\s*"([^"]+)"/);
  if (capture(/ttl\s*\{\s*attribute_name\s*=\s*"([^"]+)"/) !== TTL_ATTRIBUTE)
    throw new Error("The module's TTL attribute differs from the adapter's");
  if (source.includes("global_secondary_index"))
    throw new Error("The module declares an index this test does not create");
  return {
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [pk, sk].map((AttributeName) => ({
      AttributeName,
      AttributeType: "S",
    })),
    KeySchema: [
      { AttributeName: pk, KeyType: "HASH" },
      { AttributeName: sk, KeyType: "RANGE" },
    ],
  };
}

async function api(action: string, input: Record<string, unknown>) {
  if (!endpoint) throw new Error("Missing emulator");
  const body = JSON.stringify(input);
  const signed = await signAwsRequest({
    url: `${endpoint}/`,
    method: "POST",
    body,
    service: "dynamodb",
    region: "us-east-1",
    accessKeyId: environment.AWS_ACCESS_KEY_ID,
    secretAccessKey: environment.AWS_SECRET_ACCESS_KEY,
    headers: {
      "content-type": "application/x-amz-json-1.0",
      "x-amz-target": `DynamoDB_20120810.${action}`,
    },
  });
  const response = await fetch(signed.url, {
    method: "POST",
    body,
    headers: signed.headers,
  });
  if (!response.ok)
    throw new Error(`Emulator ${action} failed: ${await response.text()}`);
  return response.json();
}

describe.skipIf(!endpoint)("DynamoDB store on an emulator", () => {
  storeContract(
    "store-dynamodb (emulator)",
    async () => {
      const table = `seifert-${randomUUID().replaceAll("-", "")}`;
      await api("CreateTable", { ...(await tableShape()), TableName: table });
      await api("UpdateTimeToLive", {
        TableName: table,
        TimeToLiveSpecification: {
          Enabled: true,
          AttributeName: TTL_ATTRIBUTE,
        },
      });
      const store = create(
        { table, region: "us-east-1", endpoint },
        { environment },
      );
      return { store, dispose: () => api("DeleteTable", { TableName: table }) };
    },
    {
      timeoutMs: 120_000,
      concurrency: { workersPerStack: 3, jobsPerWorker: 2 },
    },
  );
});
