import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { queueKey } from "@moriyoshi/seifert-core";
import { storeContract } from "@moriyoshi/seifert-testing";
import { afterAll, describe, expect, it } from "vitest";
import { create, infra, manifest, sqliteStore } from "./index.js";
import { SqliteStore } from "./store.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const scratch: string[] = [];
async function scratchDir(): Promise<string> {
  const root =
    process.env.SEIFERT_TEST_TMP ?? join(REPO, ".agents-workspace/tmp");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "store-sqlite-"));
  scratch.push(dir);
  return dir;
}
afterAll(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
});

storeContract("store-sqlite (memory)", async () => {
  const store = create({ path: ":memory:" });
  return { store, dispose: () => store.close?.() };
});
storeContract("store-sqlite (file, two connections)", async () => {
  // Writes go through one connection and reads through another, so every condition is checked
  // against what SQLite committed, not against a connection's own state.
  const path = join(await scratchDir(), "store.db");
  const writer = new SqliteStore({ path });
  const reader = new SqliteStore({ path });
  const store = new Proxy(reader, {
    get(target, key, receiver) {
      if (key === "transact" || key === "runnerJournal")
        return (writer[key] as (...args: unknown[]) => unknown).bind(writer);
      return Reflect.get(target, key, receiver);
    },
  });
  return {
    store,
    dispose: () => {
      writer.close();
      reader.close();
    },
  };
});

describe("store-sqlite", () => {
  it("declares the store manifest and needs no IAM policy", () => {
    expect(manifest).toMatchObject({
      id: "store-sqlite",
      kind: "store",
      capabilities: { conditionalWrites: true },
    });
    expect(Object.keys(infra.capabilities).sort()).toEqual([
      "job-write",
      "read",
      "write",
    ]);
    expect(sqliteStore({ path: "/var/lib/seifert/store.db" })).toMatchObject({
      manifest,
      infra,
      runtimeModule: "@moriyoshi/seifert-store-sqlite",
    });
  });

  it("keeps its data across reopening and refuses another schema version", async () => {
    const path = join(await scratchDir(), "reopen.db");
    const first = new SqliteStore({ path });
    await first.transact([
      {
        op: "enqueue",
        entry: {
          stack: "net",
          key: queueKey(1, "j"),
          jobId: "j",
          kind: "plan",
          phase: "plan",
          enqueuedAt: 1,
        },
      },
    ]);
    first.close();
    const second = new SqliteStore({ path });
    expect((await second.listQueue("net")).map((e) => e.jobId)).toEqual(["j"]);
    second.close();
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(path);
    raw.exec("UPDATE seifert_meta SET value = '99' WHERE key = 'schema'");
    raw.close();
    expect(() => new SqliteStore({ path })).toThrow(/schema 99/);
  });

  it("enforces append-only decisions and audit events in the schema itself", async () => {
    const path = join(await scratchDir(), "append.db");
    const store = new SqliteStore({ path });
    await store.transact([
      {
        op: "putAudit",
        event: {
          stack: "net",
          at: 1,
          id: "e1",
          type: "job.submitted",
          principal: {
            kind: "system",
            issuer: "seifert",
            subject: "t",
            canonicalId: "system:t",
            actor: "system",
          },
        },
      },
    ]);
    store.close();
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(path);
    expect(() => raw.exec("DELETE FROM audit")).toThrow(/append-only/);
    expect(() => raw.exec("UPDATE audit SET data = '{}'")).toThrow(
      /append-only/,
    );
    expect(() => raw.exec("DELETE FROM decisions")).not.toThrow();
    raw.close();
  });

  it("drops expired credential records", async () => {
    let now = 1_000;
    const store = create({ path: ":memory:" }, { clock: { now: () => now } });
    const principal = {
      kind: "system" as const,
      issuer: "s",
      subject: "t",
      canonicalId: "system:t",
      actor: "system" as const,
    };
    const credential = (planId: string, expiresAt: number) => ({
      op: "putCredential" as const,
      credential: {
        planId,
        slot: "prod",
        planJobId: "j",
        mode: "direct" as const,
        accountId: "111111111111",
        ciphertext: "AQ",
        principal,
        callerArn: "arn",
        suppliedAt: 0,
        expiresAt,
      },
    });
    await store.transact([credential("p1", 2_000)]);
    now = 3_000;
    await store.transact([credential("p2", 9_000)]);
    expect(await store.getCredential("p1", "prod", 0)).toBeNull();
    expect(await store.getCredential("p2", "prod", 3_000)).not.toBeNull();
  });
});
