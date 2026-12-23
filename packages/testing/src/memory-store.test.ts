import type { LeaseRecord, StoreOp } from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "./memory-store.js";
import { runConcurrencyScenario, storeContract } from "./store-contract.js";

storeContract("memory", async () => ({ store: new MemoryStore() }));
storeContract("memory (no pauses)", async () => ({
  store: new MemoryStore({ pause: async () => {} }),
}));

/** A store that does not enforce the lease's holder, and whose reads hide it. */
class BrokenLeaseStore extends MemoryStore {
  protected override holds(op: StoreOp): boolean {
    if (op.op === "takeLease")
      return (
        (this.leases.get(op.stack)?.fencingToken ?? null) === op.expectedToken
      );
    if (op.op === "checkLease" || op.op === "releaseLease") return true;
    return super.holds(op);
  }
  override async getLease(stack: string): Promise<LeaseRecord | null> {
    const lease = await super.getLease(stack);
    return lease ? { stack, fencingToken: lease.fencingToken } : null;
  }
}

describe("the concurrency scenario", () => {
  it("detects a store that grants an overlapping lease", async () => {
    const report = await runConcurrencyScenario(new BrokenLeaseStore(), {
      stacks: 2,
      workersPerStack: 4,
      // Interleavings are random; with more jobs an overlap is all but certain (about 1 run in 50
      // saw none with 2).
      jobsPerWorker: 4,
    });
    expect(report.violations.length).toBeGreaterThan(0);
  }, 60_000);
  it("is reproducible in what it exercises across seeds", async () => {
    for (const seed of [1, 2, 3]) {
      const report = await runConcurrencyScenario(new MemoryStore(), { seed });
      expect(report.violations).toEqual([]);
      expect(report.zombieAccepted).toBe(0);
      expect(report.consistency).toEqual([]);
    }
  }, 120_000);
});
