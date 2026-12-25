import { describe, expect, it } from "vitest";
import { parseProxySettings } from "./auth-settings.js";
import { mergeResolvedClaims, staticDirectory } from "./directory.js";
import { maskValue, SENSITIVE, UNKNOWN } from "./plan-view.js";

describe("maskValue", () => {
  it("masks sensitive values at any depth and marks unknown ones", () => {
    expect(
      maskValue(
        { a: "x", b: { c: "secret", d: [1, "s2"] }, e: [{ f: "s3" }] },
        { b: { c: true, d: [false, true] }, e: [{ f: true }] },
        { g: true, d: [false, false, true] },
      ),
    ).toEqual({
      a: "x",
      b: { c: SENSITIVE, d: [1, SENSITIVE] },
      e: [{ f: SENSITIVE }],
      g: UNKNOWN,
    });
    expect(maskValue("whole", true)).toBe(SENSITIVE);
    expect(maskValue([1], undefined, [false, true])).toEqual([1, UNKNOWN]);
    const long = maskValue("x".repeat(5000), undefined) as string;
    expect(long.length).toBeLessThan(2200);
  });
  it("never reads markers through the prototype", () => {
    expect(maskValue({ constructor: "v" }, {})).toEqual({ constructor: "v" });
  });
});

describe("directory resolution", () => {
  it("adds resolved values without removing asserted ones, and names the claims", async () => {
    const dir = staticDirectory({
      type: "static",
      claim: "groups",
      members: { "email:a@x.io": ["ops", "dev"] },
    });
    const resolved = await dir.resolve({
      canonicalId: "email:a@x.io",
      claims: {},
    });
    expect(mergeResolvedClaims({ groups: "dev" }, resolved)).toEqual({
      claims: { groups: ["dev", "ops"] },
      resolved: ["groups"],
    });
    expect(
      mergeResolvedClaims({ groups: ["ops", "dev"] }, resolved).resolved,
    ).toEqual([]);
    expect(
      await dir.resolve({ canonicalId: "email:b@x.io", claims: {} }),
    ).toEqual({});
    expect(
      mergeResolvedClaims({}, { __proto__: ["x"] } as never).resolved,
    ).toEqual([]);
  });
});

describe("proxy settings (S10)", () => {
  const base = {
    grants: [
      { claim: "sub", value: "a", stacks: ["*all"], scopes: ["stack:read"] },
    ],
  };
  it("defaults recent authentication and validates it", () => {
    const s = parseProxySettings({
      ...base,
      preset: "google-iap",
      audience: "/projects/1",
    });
    expect(s.recentAuth).toEqual({ maxAgeSec: 900, source: "claims" });
    expect(() =>
      parseProxySettings({
        ...base,
        preset: "google-iap",
        audience: "a",
        recentAuth: { source: "proxy-session" },
      }),
    ).toThrow(/recentAuth.source/);
    expect(
      parseProxySettings({
        ...base,
        preset: "aws-alb",
        signer:
          "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/x/0123456789abcdef",
        canonicalId: { type: "email" },
        recentAuth: { source: "proxy-session", maxAgeSec: 1800 },
      }).recentAuth,
    ).toEqual({ source: "proxy-session", maxAgeSec: 1800 });
    expect(() =>
      parseProxySettings({
        ...base,
        preset: "google-iap",
        audience: "a",
        recentAuth: { maxAgeSec: 5 },
      }),
    ).toThrow(/maxAgeSec/);
  });
  it("refuses an audience for aws-verified-access, keys for dev, and unknown directory types", () => {
    expect(() =>
      parseProxySettings({
        ...base,
        preset: "aws-verified-access",
        signer:
          "arn:aws:ec2:us-east-1:111111111111:verified-access-instance/vai-0123456789abcdef0",
        audience: "x",
        canonicalId: { type: "email" },
      }),
    ).toThrow(/proxyAuth.audience/);
    expect(() =>
      parseProxySettings({
        ...base,
        preset: "aws-verified-access",
        signer:
          "arn:aws:ec2:us-east-1:111111111111:verified-access-instance/vai-0123456789abcdef0",
        issuer: "https://idp.example.com",
        canonicalId: { type: "email" },
      }),
    ).toThrow(/proxyAuth.issuer/);
    expect(() =>
      parseProxySettings({ ...base, preset: "dev", jwks: { keys: [{}] } }),
    ).toThrow(/proxyAuth.jwks/);
    expect(parseProxySettings({ ...base, preset: "dev" }).canonicalId).toEqual({
      type: "email",
    });
    expect(() =>
      parseProxySettings({
        ...base,
        preset: "dev",
        directory: { type: "okta" },
      }),
    ).toThrow(/directory.type/);
    expect(() =>
      parseProxySettings({
        ...base,
        preset: "dev",
        directory: { type: "static", members: { nope: [] } },
      }),
    ).toThrow(/directory.members.nope/);
  });
});
