// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/grants.test.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// Grants name `stacks` instead of an organization; problems are reported with dotted paths.
import { describe, expect, it } from "vitest";
import { type GrantSetting, parseAuthSettings } from "./auth-settings.js";
import { claimAt, conditionsMatch } from "./claims.js";

const K8S = {
  sub: "system:serviceaccount:apps:reporter",
  "kubernetes.io": {
    namespace: "apps",
    serviceaccount: { name: "reporter" },
  },
  groups: ["a", "b"],
  ref_protected: "true",
  flag: true,
  n: 7,
  email: "Dev@Example.test",
  email_verified: true,
};
const parse = (grant: Record<string, unknown>) =>
  parseAuthSettings({
    issuers: [
      {
        issuer: "https://issuer.example.test",
        audience: "x",
        canonicalId: { type: "claim", claim: "sub", prefix: "k8s:" },
        grants: [{ stacks: ["s"], scopes: ["stack:read"], ...grant }],
      },
    ],
  }).issuers[0]?.grants[0] as GrantSetting;
const m = (
  grant: Record<string, unknown>,
  claims: Record<string, unknown> = K8S,
) => conditionsMatch(parse(grant), claims, false);

describe("grant matching", () => {
  it("keeps a single top-level claim grant unchanged", () => {
    expect(m({ claim: "sub", value: K8S.sub })).toBe(true);
    expect(m({ claim: "sub", value: "other" })).toBe(false);
    expect(m({ claim: "groups", value: "b" })).toBe(true);
    expect(m({ claim: "groups", value: "c" })).toBe(false);
    // a plain string is one exact key: never a path
    expect(m({ claim: "kubernetes.io", value: "apps" })).toBe(false);
    expect(m({ claim: "missing", value: "x" })).toBe(false);
  });
  it("matches a conjunction only when every part matches", () => {
    const all = [
      { claim: ["kubernetes.io", "namespace"], value: "apps" },
      { claim: ["kubernetes.io", "serviceaccount", "name"], value: "reporter" },
    ];
    expect(m({ all })).toBe(true);
    expect(m({ claim: "groups", value: "a", all })).toBe(true);
    expect(m({ claim: "groups", value: "zzz", all })).toBe(false);
    expect(
      m({
        all: [
          all[0],
          { claim: ["kubernetes.io", "serviceaccount", "name"], value: "x" },
        ],
      }),
    ).toBe(false);
  });
  it("reads nested paths: present, absent and through a non-object", () => {
    expect(m({ claim: ["kubernetes.io", "namespace"], value: "apps" })).toBe(
      true,
    );
    expect(m({ claim: ["kubernetes.io", "pod", "name"], value: "p" })).toBe(
      false,
    );
    expect(m({ claim: ["sub", "x"], value: "y" })).toBe(false);
    expect(m({ claim: ["groups", "0"], value: "a" })).toBe(false);
    // Configuration refuses such a path; the reader would not follow it either.
    expect(claimAt(K8S, ["constructor", "name"])).toBeUndefined();
    expect(m({ claim: ["kubernetes.io"], value: "apps" })).toBe(false);
  });
  it("is type-strict and has no partial matches", () => {
    expect(m({ claim: "ref_protected", value: "true" })).toBe(true);
    expect(m({ claim: "ref_protected", value: true })).toBe(false);
    expect(m({ claim: "flag", value: true })).toBe(true);
    expect(m({ claim: "flag", value: "true" })).toBe(false);
    expect(m({ claim: "n", value: 7 })).toBe(true);
    expect(m({ claim: "n", value: "7" })).toBe(false);
    expect(m({ claim: ["kubernetes.io", "namespace"], value: "app" })).toBe(
      false,
    );
  });
  it("treats email case-insensitively and only when verified", () => {
    expect(m({ claim: "email", value: "dev@example.test" })).toBe(true);
    expect(m({ claim: ["email"], value: "dev@example.test" })).toBe(true);
    expect(
      m(
        { all: [{ claim: "email", value: "dev@example.test" }] },
        { ...K8S, email_verified: false },
      ),
    ).toBe(false);
  });
  it("matches an array-valued nested claim by membership", () => {
    expect(m({ claim: ["a", "b"], value: "y" }, { a: { b: ["x", "y"] } })).toBe(
      true,
    );
    expect(m({ claim: ["a", "b"], value: "z" }, { a: { b: ["x", "y"] } })).toBe(
      false,
    );
  });
});

describe("grant validation", () => {
  const bad = (grant: Record<string, unknown>, re: RegExp) =>
    expect(() => parse(grant)).toThrow(re);
  it("needs a condition, and claim with value together", () => {
    bad({}, /Needs claim and value, or all/);
    bad({ claim: "sub" }, /go together/);
    bad({ value: "x" }, /go together/);
  });
  it("rejects empty or over-deep paths and empty segments", () => {
    bad({ claim: [], value: "x" }, /non-empty list/);
    bad({ claim: ["a", ""], value: "x" }, /grants\.0\.claim\.1:/);
    bad({ claim: "", value: "x" }, /claim/);
    bad(
      { claim: ["a", "b", "c", "d", "e", "f"], value: "x" },
      /more than 5 segments/i,
    );
  });
  it("bounds the all list and its entries", () => {
    bad({ all: [] }, /non-empty list/);
    bad(
      { all: Array.from({ length: 11 }, () => ({ claim: "a", value: "b" })) },
      /more than 10/i,
    );
    bad({ all: [{ claim: "a" }] }, /Needs both/);
    bad(
      { all: [{ claim: "a", value: "b", extra: 1 }] },
      /grants\.0\.all\.0\.extra: Unknown setting/,
    );
  });
  it("rejects wildcards and non-finite numbers", () => {
    bad({ claim: "a", value: "x*" }, /wildcards/);
    bad({ all: [{ claim: "a", value: "x?" }] }, /wildcards/);
    bad({ claim: "a", value: Number.NaN }, /finite/);
    bad({ claim: "a", value: null }, /value/);
  });
});

describe("grant settings", () => {
  const issuer = (grant: Record<string, unknown>) => ({
    issuer: "https://issuer.example.test",
    audience: "x",
    canonicalId: { type: "claim", claim: "sub", prefix: "idp:" },
    grants: [grant],
  });
  const bad = (grant: Record<string, unknown>, re: RegExp) =>
    expect(() => parseAuthSettings({ issuers: [issuer(grant)] })).toThrow(re);
  it("parse to the same shape for each preset and for a plain issuer", () => {
    const grants = [
      {
        claim: "groups",
        value: "admins",
        stacks: ["net"],
        scopes: ["stack:read"],
      },
    ];
    for (const entry of [
      { preset: "github-actions", audience: "a", grants },
      {
        preset: "gitlab",
        issuer: "https://gitlab.example.test",
        audience: "a",
        grants,
      },
      issuer(grants[0] as Record<string, unknown>),
    ]) {
      const s = parseAuthSettings({ issuers: [entry] });
      expect(s.issuers[0]?.grants).toEqual(grants);
    }
  });
  it("names exact stacks or the reserved *all alone, never a wildcard", () => {
    const g = { claim: "sub", value: "u", scopes: ["stack:read"] };
    bad({ ...g }, /grants\.0\.stacks: Must be a non-empty list/);
    bad({ ...g, stacks: [] }, /grants\.0\.stacks/);
    bad({ ...g, stacks: ["prod-*"] }, /grants\.0\.stacks\.0: .*no wildcards/);
    bad({ ...g, stacks: ["*"] }, /grants\.0\.stacks\.0/);
    bad({ ...g, stacks: ["*all", "net"] }, /list it alone/);
    expect(
      parseAuthSettings({ issuers: [issuer({ ...g, stacks: ["*all"] })] })
        .issuers[0]?.grants[0]?.stacks,
    ).toEqual(["*all"]);
  });
  it("accepts Seifert's scopes only, deduplicated", () => {
    const g = { claim: "sub", value: "u", stacks: ["net"] };
    bad(
      { ...g, scopes: ["event:read"] },
      /grants\.0\.scopes: Must be a non-empty subset/,
    );
    bad({ ...g, scopes: [] }, /grants\.0\.scopes/);
    expect(
      parseAuthSettings({
        issuers: [issuer({ ...g, scopes: ["plan:create", "plan:create"] })],
      }).issuers[0]?.grants[0]?.scopes,
    ).toEqual(["plan:create"]);
  });
  it("refuses claim paths through object machinery", () => {
    const g = { stacks: ["net"], scopes: ["stack:read"] };
    bad({ ...g, claim: "__proto__", value: "x" }, /reserved name __proto__/);
    bad(
      { ...g, claim: ["a", "constructor"], value: "x" },
      /grants\.0\.claim\.1/,
    );
  });
});
