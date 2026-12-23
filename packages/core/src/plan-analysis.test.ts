import { describe, expect, it } from "vitest";
import exclusion from "./fixtures/plan-exclusion.json" with { type: "json" };
import {
  changeKind,
  changesFingerprint,
  matchesScope,
  planFingerprint,
  riskTier,
  summarizeChanges,
  tierPolicySchema,
  webCryptoFingerprintKey,
} from "./plan-analysis.js";
import { parsedFixture, plan } from "./test-support/plans.js";

async function hmacKey(seed: number) {
  return webCryptoFingerprintKey(
    await crypto.subtle.importKey(
      "raw",
      new Uint8Array(32).fill(seed),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    ),
  );
}

const key = await hmacKey(1);

describe("plan analysis", () => {
  it("summarizes the real exclusion fixture", () => {
    const summary = summarizeChanges(parsedFixture(exclusion).resource_changes);
    expect(summary).toEqual({
      create: 4,
      update: 4,
      delete: 1,
      replace: 1,
      forget: 0,
      read: 0,
      noOp: 5,
      changes: 10,
      destroyed: 2,
      types: ["terraform_data"],
    });
  });
  it("folds both replace orders into replace", () => {
    const p = plan([
      { address: "aws_instance.a", actions: ["delete", "create"] },
      { address: "aws_instance.b", actions: ["create", "delete"] },
      { address: "aws_instance.c", actions: ["forget"] },
      { address: "data.aws_ami.x", actions: ["read"] },
    ]);
    expect(p.resource_changes.map(changeKind)).toEqual([
      "replace",
      "replace",
      "forget",
      "read",
    ]);
    expect(summarizeChanges(p.resource_changes)).toMatchObject({
      replace: 2,
      forget: 1,
      read: 1,
      changes: 3,
      destroyed: 2,
    });
  });
  it("matches scopes exactly", () => {
    const p = plan([
      {
        address: 'module.net["a"].aws_vpc.main[0]',
        actions: ["update"],
        provider: "registry.terraform.io/hashicorp/aws",
      },
    ]);
    const change = p.resource_changes[0];
    if (!change) throw new Error("unreachable");
    expect(matchesScope(change, "all")).toBe(true);
    expect(matchesScope(change, { types: ["aws_vpc"] })).toBe(true);
    expect(matchesScope(change, { types: ["aws_vp"] })).toBe(false);
    expect(
      matchesScope(change, { addresses: ["module.net.aws_vpc.main"] }),
    ).toBe(true);
    expect(
      matchesScope(change, { addresses: ['module.net["a"].aws_vpc.main[0]'] }),
    ).toBe(true);
    expect(matchesScope(change, { modules: ["module.net"] })).toBe(true);
    expect(matchesScope(change, { modules: ["root"] })).toBe(false);
    expect(
      matchesScope(change, { actions: ["update"], types: ["aws_vpc"] }),
    ).toBe(true);
    expect(matchesScope(change, { actions: ["delete"] })).toBe(false);
    expect(
      matchesScope(change, {
        providers: ["registry.terraform.io/hashicorp/aws"],
      }),
    ).toBe(true);
  });
  it("fingerprints are stable and normalize unknowns", async () => {
    const base = {
      address: "aws_db_instance.main",
      actions: ["update"],
      before: { password: "old", size: 1, tags: { b: "2", a: "1" } },
      after: { password: "new", size: 2, tags: { a: "1", b: "2" } },
      before_sensitive: { password: true },
      after_sensitive: { password: true },
    };
    const a = await planFingerprint(plan([base]), key);
    expect(a).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    // Key order does not matter.
    const reordered = await planFingerprint(
      plan([
        {
          ...base,
          before: { tags: { a: "1", b: "2" }, size: 1, password: "old" },
          after: { size: 2, tags: { b: "2", a: "1" }, password: "new" },
        },
      ]),
      key,
    );
    expect(reordered).toBe(a);
    // A visible value does.
    expect(
      await planFingerprint(
        plan([{ ...base, after: { ...base.after, size: 3 } }]),
        key,
      ),
    ).not.toBe(a);
    // An unknown value is the same whatever placeholder the after object omits or holds.
    const u1 = await planFingerprint(
      plan([
        {
          address: "aws_instance.x",
          actions: ["create"],
          after: { ami: "a" },
          after_unknown: { id: true },
        },
      ]),
      key,
    );
    const u2 = await planFingerprint(
      plan([
        {
          address: "aws_instance.x",
          actions: ["create"],
          after: { ami: "a", id: null },
          after_unknown: { id: true },
        },
      ]),
      key,
    );
    expect(u1).toBe(u2);
    // No-op and read changes are ignored; so is change order.
    const withNoise = await changesFingerprint(
      plan([
        {
          address: "aws_s3_bucket.z",
          actions: ["no-op"],
          before: { a: 1 },
          after: { a: 1 },
        },
        base,
        { address: "data.aws_ami.x", actions: ["read"] },
      ]).resource_changes,
      key,
    );
    expect(withNoise).toBe(a);
  });
  it("fingerprints change when only a sensitive value changes", async () => {
    const change = (password: unknown, sensitive: boolean) => ({
      address: "aws_db_instance.main",
      actions: ["update"],
      before: { password: "old", size: 1 },
      after: { password, size: 2 },
      before_sensitive: { password: true },
      after_sensitive: sensitive ? { password: true } : {},
    });
    const a = await planFingerprint(plan([change("new", true)]), key);
    // A different secret is a different change, so approvals must not carry over.
    expect(await planFingerprint(plan([change("other", true)]), key)).not.toBe(
      a,
    );
    // So is the same value no longer marked sensitive.
    expect(await planFingerprint(plan([change("new", false)]), key)).not.toBe(
      a,
    );
    // Nested sensitive marks work the same way.
    const nested = (value: string) =>
      plan([
        {
          address: "aws_secretsmanager_secret_version.v",
          actions: ["update"],
          before: { secret: { inner: "x" } },
          after: { secret: { inner: value } },
          before_sensitive: { secret: { inner: true } },
          after_sensitive: { secret: { inner: true } },
        },
      ]);
    expect(await planFingerprint(nested("y"), key)).not.toBe(
      await planFingerprint(nested("z"), key),
    );
    // The fingerprint is keyed: another deployment's key gives another value, and the secret does
    // not appear in it.
    const other = await planFingerprint(
      plan([change("new", true)]),
      await hmacKey(2),
    );
    expect(other).not.toBe(a);
    expect(a).not.toContain("new");
  });
  it("scopes fingerprints and keeps __proto__ keys inert", async () => {
    const p = plan([
      { address: "aws_iam_role.r", actions: ["create"], after: { name: "r" } },
      { address: "aws_s3_bucket.b", actions: ["create"], after: { name: "b" } },
    ]);
    const iam = await planFingerprint(p, key, { types: ["aws_iam_role"] });
    const p2 = plan([
      { address: "aws_iam_role.r", actions: ["create"], after: { name: "r" } },
      {
        address: "aws_s3_bucket.b",
        actions: ["create"],
        after: { name: "changed" },
      },
    ]);
    expect(await planFingerprint(p2, key, { types: ["aws_iam_role"] })).toBe(
      iam,
    );
    expect(await planFingerprint(p2, key)).not.toBe(
      await planFingerprint(p, key),
    );
    const polluted = plan([
      {
        address: "aws_s3_bucket.b",
        actions: ["create"],
        after: JSON.parse('{"__proto__":{"polluted":true},"name":"b"}'),
        after_unknown: JSON.parse('{"__proto__":true}'),
      },
    ]);
    const fp = await planFingerprint(polluted, key);
    expect(fp).toMatch(/^hmac-sha256:/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
  it("assigns risk tiers first-wins", () => {
    const tiers = tierPolicySchema.parse([
      { name: "no-op", when: { maxChanges: 0 } },
      { name: "low", when: { maxDestroy: 0, typesNotIn: ["aws_iam_role"] } },
      { name: "standard", when: { maxDestroy: 0 } },
      { name: "destructive" },
    ]);
    const tier = (changes: Parameters<typeof plan>[0]) =>
      riskTier(summarizeChanges(plan(changes).resource_changes), tiers);
    expect(tier([])).toBe("no-op");
    expect(tier([{ address: "aws_s3_bucket.a", actions: ["create"] }])).toBe(
      "low",
    );
    expect(tier([{ address: "aws_iam_role.a", actions: ["create"] }])).toBe(
      "standard",
    );
    expect(
      tier([{ address: "aws_s3_bucket.a", actions: ["delete", "create"] }]),
    ).toBe("destructive");
  });
  it("validates tier policies", () => {
    expect(
      tierPolicySchema.safeParse([{ name: "a", when: { maxChanges: 0 } }])
        .success,
    ).toBe(false);
    expect(
      tierPolicySchema.safeParse([{ name: "a" }, { name: "a" }]).success,
    ).toBe(false);
    expect(
      tierPolicySchema.safeParse([
        { name: "a", when: { typesNotIn: ["aws_*"] } },
        { name: "b" },
      ]).success,
    ).toBe(false);
    expect(
      tierPolicySchema.safeParse([
        { name: "a", when: { unknown: 1 } },
        { name: "b" },
      ]).success,
    ).toBe(false);
  });
});
