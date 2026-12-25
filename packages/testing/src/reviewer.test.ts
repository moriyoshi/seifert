import { describe, expect, it } from "vitest";
import { sampleBundle } from "./reviewer-contract.js";

// The contract runs against each adapter (reviewer-http, reviewer-lambda); the scripted fake has
// no backend that verifies requests, so the workflow tests exercise it instead.
describe("the reviewer contract's sample bundle", () => {
  it("is a bundle in the current format", () => {
    expect(sampleBundle().format).toBe("seifert-review-bundle/v1");
  });
});
