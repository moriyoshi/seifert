import { describe, expect, it } from "vitest";
import {
  compareVersions,
  parseConstraints,
  parseVersion,
  satisfiesConstraints,
  type VersionConstraint,
} from "./terraform-version.js";

const v = (text: string) => {
  const parsed = parseVersion(text);
  if (!parsed) throw new Error(`bad version ${text}`);
  return parsed;
};
const c = (text: string) => {
  const parsed = parseConstraints(text);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed as VersionConstraint[];
};
const ok = (version: string, constraints: string) =>
  satisfiesConstraints(v(version), c(constraints));

describe("terraform versions", () => {
  it("parses strictly", () => {
    expect(parseVersion("1.2.3")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
    });
    expect(parseVersion("1.2.3-beta.1")?.prerelease).toEqual(["beta", "1"]);
    for (const bad of [
      "1.2",
      "v1.2.3",
      "01.2.3",
      "1.2.3+meta",
      "1.2.3-",
      "1.2.3-01",
    ])
      expect(parseVersion(bad), bad).toBeUndefined();
  });
  it("orders by semver precedence", () => {
    const ordered = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "1.0.1",
      "1.10.0",
    ];
    for (let i = 1; i < ordered.length; i++)
      expect(
        compareVersions(v(ordered[i - 1] as string), v(ordered[i] as string)),
      ).toBe(-1);
  });
  it("evaluates operators with zero-padded partial versions", () => {
    expect(ok("1.2.0", "1.2")).toBe(true);
    expect(ok("1.2.0", "= 1.2.0")).toBe(true);
    expect(ok("1.2.1", "!= 1.2.0")).toBe(true);
    expect(ok("2.0.0", "> 1")).toBe(true);
    expect(ok("1.0.0", "> 1")).toBe(false);
    expect(ok("6.10.0", ">= 6.0, < 7.0")).toBe(true);
    expect(ok("7.0.0", ">= 6.0, < 7.0")).toBe(false);
    expect(ok("1.2.3", "<= 1.2.3")).toBe(true);
  });
  it("lets only the rightmost component increment for ~>", () => {
    expect(ok("1.0.5", "~> 1.0.4")).toBe(true);
    expect(ok("1.1.0", "~> 1.0.4")).toBe(false);
    expect(ok("1.0.3", "~> 1.0.4")).toBe(false);
    expect(ok("1.10.0", "~> 1.1")).toBe(true);
    expect(ok("2.0.0", "~> 1.1")).toBe(false);
    expect(ok("1.9.0", "~> 1")).toBe(true);
    expect(ok("2.0.0", "~> 1")).toBe(false);
  });
  it("selects prereleases only by exact constraints", () => {
    expect(ok("1.1.0-beta", ">= 1.0")).toBe(false);
    expect(ok("1.1.0-beta", "~> 1.0")).toBe(false);
    expect(ok("1.1.0-beta", "1.1.0-beta")).toBe(true);
    expect(ok("1.1.0-beta", "= 1.1.0-beta, >= 1.0")).toBe(true);
    expect(ok("1.1.0-beta", "= 1.1.0-beta, < 1.1.0")).toBe(true);
    expect(ok("1.1.0-beta", "= 1.1.0-beta, > 1.1.0")).toBe(false);
  });
  it("refuses malformed constraints", () => {
    for (const bad of [
      "",
      ">=",
      "~> x",
      ">= 1.0,",
      "=> 1.0",
      ">= 1.0.0-beta",
      "1.2.3.4",
    ])
      expect("error" in parseConstraints(bad), bad).toBe(true);
  });
});
