import { describe, expect, it } from "vitest";
import { parseIssuerSettings, parseProxySettings } from "./auth-settings.js";
import { type ActorRule, actorOf, canonicalIdOf } from "./principal.js";

const grants = [
  { claim: "sub", value: "u", stacks: ["net"], scopes: ["stack:read"] },
];

describe("canonicalIdOf: email", () => {
  const rule = { type: "email" } as const;
  it("normalizes a verified address and namespaces it", () => {
    expect(
      canonicalIdOf(
        rule,
        { email: "Alice@Example.TEST", email_verified: true },
        false,
      ),
    ).toBe("email:alice@example.test");
    // NFC: a decomposed and a precomposed "é" are one person.
    expect(
      canonicalIdOf(
        rule,
        { email: "José@example.test", email_verified: true },
        false,
      ),
    ).toBe(
      canonicalIdOf(
        rule,
        { email: "José@example.test", email_verified: true },
        false,
      ),
    );
  });
  it("needs verification from the claims or the source", () => {
    expect(
      canonicalIdOf(rule, { email: "a@example.test" }, false),
    ).toBeUndefined();
    expect(
      canonicalIdOf(
        rule,
        { email: "a@example.test", email_verified: "true" },
        false,
      ),
    ).toBeUndefined();
    expect(canonicalIdOf(rule, { email: "a@example.test" }, true)).toBe(
      "email:a@example.test",
    );
  });
  it("refuses what is not an address", () => {
    for (const email of [
      "",
      "a",
      "a b@example.test",
      "a@b@c",
      7,
      ["a@example.test"],
      `${"a".repeat(320)}@x`,
    ])
      expect(
        canonicalIdOf(rule, { email, email_verified: true }, false),
      ).toBeUndefined();
  });
  it("reads nested claims when told to", () => {
    expect(
      canonicalIdOf(
        {
          type: "email",
          claim: ["user", "email"],
          verified: ["user", "verified"],
        },
        { user: { email: "B@example.test", verified: true } },
        false,
      ),
    ).toBe("email:b@example.test");
  });
});

describe("canonicalIdOf: claim", () => {
  it("prefixes a string or a safe integer", () => {
    const rule = {
      type: "claim",
      claim: "repository_id",
      prefix: "gha:repo/",
    } as const;
    expect(canonicalIdOf(rule, { repository_id: "123456789" }, false)).toBe(
      "gha:repo/123456789",
    );
    expect(canonicalIdOf(rule, { repository_id: 42 }, false)).toBe(
      "gha:repo/42",
    );
    for (const repository_id of [
      undefined,
      "",
      1.5,
      2 ** 60,
      true,
      ["1"],
      { id: 1 },
      "a b",
      "x".repeat(257),
    ])
      expect(canonicalIdOf(rule, { repository_id }, false)).toBeUndefined();
  });
  it("without a prefix, takes only a value that is already a canonical ID", () => {
    const rule = { type: "claim", claim: "sub" } as const;
    expect(canonicalIdOf(rule, { sub: "aws:role/deployer" }, false)).toBe(
      "aws:role/deployer",
    );
    expect(canonicalIdOf(rule, { sub: "deployer" }, false)).toBeUndefined();
    expect(canonicalIdOf(rule, { sub: "Aws:x" }, false)).toBeUndefined();
  });
  it("never falls back to sub", () => {
    expect(
      canonicalIdOf(
        { type: "claim", claim: "oid", prefix: "entra:" },
        { sub: "s" },
        false,
      ),
    ).toBeUndefined();
  });
});

describe("canonical IDs across channels", () => {
  it("give the same person the same ID through the CLI's IdP and through an IAP", () => {
    const cli = parseIssuerSettings({
      issuer: "https://accounts.google.com",
      audience: "seifert-cli",
      canonicalId: { type: "email" },
      grants,
    });
    const iap = parseProxySettings({
      preset: "google-iap",
      audience: "/projects/1",
      grants,
    });
    const viaCli = canonicalIdOf(
      cli.canonicalId,
      { sub: "1077", email: "Dev@Example.test", email_verified: true },
      false,
    );
    // IAP asserts no email_verified; the preset trusts its addresses.
    const viaIap = canonicalIdOf(
      iap.canonicalId,
      { sub: "accounts.google.com:1077", email: "dev@example.test" },
      true,
    );
    expect(viaCli).toBe("email:dev@example.test");
    expect(viaIap).toBe(viaCli);
  });
  it("keep a workload's ID apart from any email ID", () => {
    const gha = parseIssuerSettings({
      preset: "github-actions",
      audience: "a",
      grants,
    });
    expect(
      canonicalIdOf(
        gha.canonicalId,
        { repository_id: "9", email: "a@b.c" },
        true,
      ),
    ).toBe("gha:repo/9");
  });
});

describe("actorOf", () => {
  const rules: ActorRule[] = [
    { claim: "groups", value: "agents", actor: "ai" },
    { claim: "groups", value: "staff", actor: "human" },
    { claim: "email", value: "ci@example.test", actor: "workload" },
  ];
  it("takes the first matching rule in order", () => {
    expect(actorOf(rules, { groups: ["staff", "agents"] }, false)).toBe("ai");
    expect(actorOf(rules, { groups: ["staff"] }, false)).toBe("human");
    expect(
      actorOf([...rules].reverse(), { groups: ["staff", "agents"] }, false),
    ).toBe("human");
  });
  it("is unknown when nothing matches, and never read from the claims themselves", () => {
    expect(actorOf(rules, { groups: ["visitors"] }, false)).toBe("unknown");
    expect(
      actorOf(rules, { actor: "human", seifert_actor: "human" }, false),
    ).toBe("unknown");
    expect(actorOf([], { groups: ["staff"] }, false)).toBe("unknown");
  });
  it("matches email rules only for verified addresses", () => {
    expect(actorOf(rules, { email: "CI@example.test" }, false)).toBe("unknown");
    expect(
      actorOf(rules, { email: "CI@example.test", email_verified: true }, false),
    ).toBe("workload");
    expect(actorOf(rules, { email: "ci@example.test" }, true)).toBe("workload");
  });
  it("is type-strict", () => {
    const flag: ActorRule[] = [{ claim: "agent", value: true, actor: "ai" }];
    expect(actorOf(flag, { agent: true }, false)).toBe("ai");
    expect(actorOf(flag, { agent: "true" }, false)).toBe("unknown");
  });
  it("can mark a matching principal unknown ahead of a broader rule", () => {
    const deny: ActorRule[] = [
      { claim: "sub", value: "shared-account", actor: "unknown" },
      { claim: "iss", value: "https://idp.example.test", actor: "human" },
    ];
    expect(
      actorOf(
        deny,
        { iss: "https://idp.example.test", sub: "shared-account" },
        false,
      ),
    ).toBe("unknown");
    expect(
      actorOf(deny, { iss: "https://idp.example.test", sub: "alice" }, false),
    ).toBe("human");
  });
});
