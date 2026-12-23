import { describe, expect, it } from "vitest";
import {
  canonicalContext,
  checkEncryptionContext,
  sourceTokenContext,
  VaultError,
} from "./vault.js";

describe("encryption contexts", () => {
  it("requires a job ID and a known purpose, and only known keys", () => {
    expect(sourceTokenContext("job-1")).toEqual({
      jobId: "job-1",
      purpose: "source-token",
    });
    for (const bad of [
      {},
      { jobId: "job-1" },
      { jobId: "job-1", purpose: "nope" },
      { jobId: "job-1", purpose: "credentials", other: "x" },
      { jobId: "job 1", purpose: "credentials" },
    ] as Record<string, string>[])
      expect(() => checkEncryptionContext(bad)).toThrow(VaultError);
  });

  it("is canonical regardless of key order", () => {
    expect(
      canonicalContext({ purpose: "credentials", jobId: "j", slot: "s" }),
    ).toEqual(
      canonicalContext({ slot: "s", jobId: "j", purpose: "credentials" }),
    );
  });
});
