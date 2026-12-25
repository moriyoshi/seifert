import { describe, expect, it } from "vitest";
import { assetBudget } from "../vite.config.ts";

describe("the asset budget", () => {
  it("fails the build for a file over the budget and passes smaller ones", () => {
    const plugin = assetBudget(100);
    const errors: string[] = [];
    const hook = plugin.generateBundle as unknown as (
      this: { error(message: string): never },
      options: unknown,
      bundle: Record<string, unknown>,
    ) => void;
    const context = {
      error(message: string): never {
        errors.push(message);
        throw new Error(message);
      },
    };
    hook.call(
      context,
      {},
      { "a.js": { type: "chunk", code: "x".repeat(100) } },
    );
    expect(errors).toEqual([]);
    expect(() =>
      hook.call(
        context,
        {},
        {
          "a.js": { type: "chunk", code: "x".repeat(101) },
          "b.png": { type: "asset", source: new Uint8Array(200) },
        },
      ),
    ).toThrow(/a\.js \(101 bytes\), b\.png \(200 bytes\)/);
  });
});
