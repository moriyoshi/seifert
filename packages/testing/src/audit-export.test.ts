import { AuditExporter } from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";
import {
  MemoryAuditArchive,
  runAuditArchiveContract,
} from "./audit-archive-contract.js";
import { ALICE } from "./store-contract.js";
import { stackEntry, workflowWorld } from "./workflow-world.js";

runAuditArchiveContract("memory", () => {
  const archive = new MemoryAuditArchive();
  return { archive, read: async (key) => archive.objects.get(key) };
});

describe("the audit exporter", () => {
  it("exports a stack's audit events and decision records once, after its cursor", async () => {
    const w = workflowWorld({
      stacks: {
        net: stackEntry({
          approval: {
            stages: [
              {
                name: "owners",
                obligations: [
                  { id: "platform", scope: "all", require: { human: 1 } },
                ],
              },
            ],
          },
        }),
      },
    });
    const stack = w.registry.get("net");
    if (!stack) throw new Error("net");
    const submitted = await w.scheduler.submit({
      stack,
      kind: "plan",
      requester: ALICE,
      timeoutMs: 600_000,
      ref: "refs/heads/main",
    });
    if (!submitted.ok) throw new Error(submitted.message);
    const archive = new MemoryAuditArchive();
    const exporter = new AuditExporter({
      store: w.store,
      archive,
      clock: w.clock,
    });
    const first = await exporter.exportStack("net");
    expect(first.written).toBe(1);
    expect([...archive.objects.keys()]).toEqual([
      expect.stringMatching(/^audit\/net\/[0-9]{15}-.+\.json$/),
    ]);
    // A decision: its audit event and its record are exported; nothing is exported twice.
    await w.store.transact([
      {
        op: "putPlan",
        plan: {
          id: "plan-x",
          stack: "net",
          jobId: submitted.job.id,
          version: 1,
          state: "valid",
          generation: 0,
          createdAt: 0,
          sha256: "1".repeat(64),
          jsonSha256: "2".repeat(64),
          fingerprint: "hmac-sha256:00",
          obligationFingerprints: {},
        },
      },
    ]);
    await w.scheduler.recordDecision(
      {
        id: "dec-1",
        planId: "plan-x",
        stack: "net",
        at: w.clock.now(),
        decision: "approve",
        obligationIds: ["platform"],
        principal: { ...ALICE, canonicalId: "email:bob@example.com" },
        planSha256: "1".repeat(64),
        fingerprints: {},
      },
      1,
    );
    const second = await exporter.exportStack("net");
    expect(second.written).toBe(2);
    expect(archive.objects.get("decisions/net/plan-x/dec-1.json")).toContain(
      '"canonicalId":"email:bob@example.com"',
    );
    expect((await exporter.exportStack("net")).written).toBe(0);
    expect((await w.store.getStackState("net"))?.auditCursor).toBe(
      second.cursor,
    );
  });
});
