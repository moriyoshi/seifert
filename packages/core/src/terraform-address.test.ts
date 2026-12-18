import { describe, expect, it } from "vitest";
import {
  configAddress,
  formatInstanceAddress,
  isModuleScope,
  moduleInScope,
  parseInstanceAddress,
  parseModuleAddress,
} from "./terraform-address.js";

describe("terraform addresses", () => {
  it("parses resource, data and module instance addresses", () => {
    expect(parseInstanceAddress("aws_s3_bucket.logs")).toEqual({
      modules: [],
      mode: "managed",
      type: "aws_s3_bucket",
      name: "logs",
    });
    const nested = parseInstanceAddress(
      'module.app["a.b]"].module.db[0].data.aws_ami.base["x\\"y"]',
    );
    expect(nested).toEqual({
      modules: [
        { name: "app", key: "a.b]" },
        { name: "db", key: 0 },
      ],
      mode: "data",
      type: "aws_ami",
      name: "base",
      key: 'x"y',
    });
    expect(nested && configAddress(nested)).toBe(
      "module.app.module.db.data.aws_ami.base",
    );
    expect(nested && formatInstanceAddress(nested)).toBe(
      'module.app["a.b]"].module.db[0].data.aws_ami.base["x\\"y"]',
    );
  });
  it("refuses malformed addresses", () => {
    for (const bad of [
      "",
      "aws_s3_bucket",
      "aws_s3_bucket.",
      "module.app",
      "aws_s3_bucket.logs[01]",
      "aws_s3_bucket.logs[",
      'aws_s3_bucket.logs["x]',
      "aws_s3_bucket.logs.extra",
      "module.[0].x.y",
      "aws_s3_bucket.logs[0][1]",
    ])
      expect(parseInstanceAddress(bad), bad).toBeUndefined();
  });
  it("parses module addresses and scopes", () => {
    expect(parseModuleAddress("")).toEqual([]);
    expect(parseModuleAddress('module.a["k"].module.b')).toEqual([
      { name: "a", key: "k" },
      { name: "b" },
    ]);
    expect(parseModuleAddress("module.a.x")).toBeUndefined();
    expect(isModuleScope("root")).toBe(true);
    expect(isModuleScope("module.a.module.b")).toBe(true);
    expect(isModuleScope('module.a["k"]')).toBe(false);
    expect(isModuleScope("a")).toBe(false);
    expect(moduleInScope("", "root")).toBe(true);
    expect(moduleInScope("module.a", "root")).toBe(false);
    expect(moduleInScope("module.a.module.b", "module.a")).toBe(true);
    expect(moduleInScope("module.ab", "module.a")).toBe(false);
  });
});
