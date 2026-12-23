import { queueKey, type StoreOp } from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";
import { DynamoItemTooLargeError } from "./errors.js";
import {
  create,
  DynamoStoreAccessDeniedError,
  DynamoStoreError,
  dynamoStore,
  infra,
  manifest,
} from "./index.js";

const environment = {
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "secret",
  AWS_REGION: "ap-northeast-1",
  SEIFERT_STORE_TABLE: "demo-store",
};

interface Call {
  action: string;
  body: Record<string, unknown>;
}
/** A fetch that records each DynamoDB call and answers from a script. */
function scripted(...answers: ((call: Call) => Response)[]) {
  const calls: Call[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const call = {
      action: (headers.get("x-amz-target") ?? "").replace(
        "DynamoDB_20120810.",
        "",
      ),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    };
    calls.push(call);
    void input;
    const answer = answers.shift();
    return answer ? answer(call) : json({});
  }) as typeof globalThis.fetch;
  return { calls, store: create({}, { environment, fetch }) };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/x-amz-json-1.0" },
  });
const cancelled =
  (...codes: string[]) =>
  () =>
    json(
      {
        __type: "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
        CancellationReasons: codes.map((Code) => ({ Code })),
      },
      400,
    );

const plan = {
  id: "p1",
  stack: "net",
  jobId: "j1",
  version: 1,
  state: "valid" as const,
  generation: 0,
  createdAt: 1,
  sha256: "a".repeat(64),
  jsonSha256: "b".repeat(64),
  fingerprint: "hmac-sha256:00",
  obligationFingerprints: {},
};

describe("store-dynamodb", () => {
  it("declares the store manifest, the module contract and the requirement capabilities", () => {
    expect(manifest).toMatchObject({
      id: "store-dynamodb",
      kind: "store",
      capabilities: { conditionalWrites: true },
      requires: ["aws-credentials"],
    });
    expect(infra.module).toMatchObject({
      provider: "aws",
      component: "dynamodb",
    });
    expect(Object.keys(infra.capabilities).sort()).toEqual([
      "job-write",
      "read",
      "write",
    ]);
    expect(infra.bindings.map((b) => b.name)).toEqual(["SEIFERT_STORE_TABLE"]);
    expect(dynamoStore().runtimeModule).toBe(
      "@moriyoshi/seifert-store-dynamodb",
    );
    expect(() => dynamoStore({ endpoint: "not a url" })).toThrow();
  });

  it("needs a table, a region and a plain endpoint", () => {
    expect(() =>
      create({}, { environment: { AWS_REGION: "us-east-1" } }),
    ).toThrow(/table/);
    expect(() => create({ table: "tbl" })).toThrow(/region/);
    expect(() =>
      create({
        table: "tbl",
        region: "us-east-1",
        endpoint: "http://127.0.0.1:1/x",
      }),
    ).toThrow(/endpoint/);
  });

  it("writes every operation set as one idempotent transaction with its conditions", async () => {
    const { calls, store } = scripted();
    expect(
      await store.transact([
        {
          op: "takeLease",
          stack: "net",
          expectedToken: 4,
          now: 100,
          jobId: "j1",
          fencingToken: 5,
          acquiredAt: 100,
          expiresAt: 900,
        },
        { op: "dequeue", stack: "net", key: queueKey(7, "j1") },
        { op: "putPlan", plan },
        { op: "checkState", stack: "net", version: 0 },
      ]),
    ).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.action).toBe("TransactWriteItems");
    expect(call?.body.ClientRequestToken).toMatch(/^[0-9a-f-]{36}$/);
    const items = call?.body.TransactItems as Record<
      string,
      Record<string, unknown>
    >[];
    expect(items).toHaveLength(5);
    expect(items[0]?.Put).toMatchObject({
      TableName: "demo-store",
      Item: {
        PK: { S: "STACK#net" },
        SK: { S: "LEASE" },
        fencingToken: { N: "5" },
        jobId: { S: "j1" },
        expiresAt: { N: "900" },
      },
      ConditionExpression:
        "fencingToken = :token AND (attribute_not_exists(jobId) OR expiresAt < :now)",
      ExpressionAttributeValues: { ":token": { N: "4" }, ":now": { N: "100" } },
    });
    expect(items[1]?.Delete).toMatchObject({
      Key: { PK: { S: "STACK#net" }, SK: { S: `Q#${queueKey(7, "j1")}` } },
    });
    expect(items[2]?.Put).toMatchObject({
      Item: { PK: { S: "PLAN#p1" }, state: { S: "valid" } },
      ConditionExpression: "attribute_not_exists(PK)",
    });
    expect(items[3]?.Put).toMatchObject({
      Item: { PK: { S: "STACK#net" }, SK: { S: "PLAN#p1" } },
    });
    expect(items[4]?.ConditionCheck).toMatchObject({
      Key: { SK: { S: "STATE" } },
      ConditionExpression: "attribute_not_exists(PK)",
    });
  });

  it("maps a cancellation's reasons back to the operation that failed", async () => {
    const ops: StoreOp[] = [
      { op: "putPlan", plan },
      { op: "checkState", stack: "net", version: 3 },
    ];
    expect(
      await scripted(
        cancelled("None", "None", "ConditionalCheckFailed"),
      ).store.transact(ops),
    ).toEqual({ ok: false, failed: 1 });
    expect(
      await scripted(
        cancelled("ConditionalCheckFailed", "None", "None"),
      ).store.transact(ops),
    ).toEqual({ ok: false, failed: 0 });
    expect(
      await scripted(
        cancelled("None", "TransactionConflict", "None"),
      ).store.transact(ops),
    ).toEqual({ ok: false, failed: -1 });
    await expect(
      scripted(cancelled("ValidationError", "None", "None")).store.transact(
        ops,
      ),
    ).rejects.toThrow(DynamoStoreError);
  });

  it("maps access denial and refuses oversized records before sending", async () => {
    const denied = scripted(() =>
      json({ __type: "AccessDeniedException" }, 400),
    );
    await expect(denied.store.getJob("j1")).rejects.toThrow(
      DynamoStoreAccessDeniedError,
    );
    const { calls, store } = scripted();
    await expect(
      store.transact([
        { op: "putPlan", plan: { ...plan, summary: "x".repeat(410 * 1024) } },
      ]),
    ).rejects.toThrow(DynamoItemTooLargeError);
    expect(calls).toHaveLength(0);
  });

  it("reads records consistently and parses the lease", async () => {
    const { calls, store } = scripted(
      () =>
        json({
          Item: {
            PK: { S: "STACK#net" },
            SK: { S: "LEASE" },
            fencingToken: { N: "3" },
          },
        }),
      () =>
        json({
          Item: {
            PK: { S: "STACK#net" },
            SK: { S: "LEASE" },
            fencingToken: { N: "4" },
            jobId: { S: "j" },
            acquiredAt: { N: "1" },
            expiresAt: { N: "9" },
          },
        }),
      () => json({}),
    );
    expect(await store.getLease("net")).toEqual({
      stack: "net",
      fencingToken: 3,
    });
    expect(await store.getLease("net")).toEqual({
      stack: "net",
      fencingToken: 4,
      holder: { jobId: "j", acquiredAt: 1, expiresAt: 9 },
    });
    expect(await store.getLease("net")).toBeNull();
    expect(
      calls.every(
        (c) => c.action === "GetItem" && c.body.ConsistentRead === true,
      ),
    ).toBe(true);
  });

  it("accepts a runner write that already landed and refuses a different one", async () => {
    const pointer = {
      name: "plan.tfplan",
      sha256: "e".repeat(64),
      size: 1,
      location: "jobs/j/plan.tfplan",
    };
    const conditional = () =>
      json({ __type: "ConditionalCheckFailedException" }, 400);
    const stored = (value: unknown) => () =>
      json({
        Item: {
          PK: { S: "RUN#j" },
          SK: { S: "A#plan.tfplan" },
          data: { S: JSON.stringify(value) },
        },
      });
    const same = scripted(conditional, stored(pointer));
    await same.store.runnerJournal("j").artifact(pointer);
    expect(same.calls.map((c) => c.action)).toEqual(["PutItem", "GetItem"]);
    expect(same.calls[0]?.body).toMatchObject({
      Item: { PK: { S: "RUN#j" }, SK: { S: "A#plan.tfplan" } },
    });
    const other = scripted(conditional, stored({ ...pointer, size: 2 }));
    await expect(
      other.store.runnerJournal("j").artifact(pointer),
    ).rejects.toThrow(/already recorded/);
  });
});
