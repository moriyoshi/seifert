import { describe, expect, it } from "vitest";
import { checkExecutorJob, ExecutorError } from "./executor.js";

const job = {
  jobId: "job-1",
  stack: "prod",
  kind: "plan",
  phase: "plan",
  timeoutMs: 60_000,
} as const;

describe("executor jobs", () => {
  it("accepts a job within the limit and refuses one over it", () => {
    expect(checkExecutorJob(job, 60)).toBe(job);
    expect(() => checkExecutorJob(job, 59)).toThrow(
      expect.objectContaining({ code: "too-long" }),
    );
  });

  it("refuses malformed identifiers", () => {
    for (const bad of [
      { jobId: "" },
      { stack: "Prod" },
      { planId: "a/b" },
      { timeoutMs: 1.5 },
    ])
      expect(() => checkExecutorJob({ ...job, ...bad }, 3600)).toThrow(
        ExecutorError,
      );
  });
});
