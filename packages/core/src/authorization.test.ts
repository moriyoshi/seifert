import { describe, expect, it } from "vitest";
import { parseIssuerSettings } from "./auth-settings.js";
import {
  accessFor,
  authorize,
  impliedScopes,
  NEVER_IMPLIED_SCOPES,
  SCOPE_IMPLICATIONS,
  SCOPES,
  type Scope,
  scopeSatisfied,
  sourceShaAllowed,
  stacksAllowing,
} from "./authorization.js";

describe("scope implications", () => {
  it("follow the Authorization table", () => {
    const implied = (scope: Scope) => [...impliedScopes([scope])].sort();
    expect(implied("stack:read")).toEqual(["stack:read"]);
    expect(implied("plan:create")).toEqual(["plan:create", "stack:read"]);
    expect(implied("apply:create")).toEqual(["apply:create", "stack:read"]);
    expect(implied("plan:review")).toEqual(["plan:review", "stack:read"]);
    expect(implied("plan:approve")).toEqual([
      "plan:approve",
      "plan:review",
      "stack:read",
    ]);
    expect(implied("credentials:supply")).toEqual(["credentials:supply"]);
    expect(implied("job:cancel")).toEqual(["job:cancel", "stack:read"]);
    expect(implied("stack:unlock")).toEqual(["stack:unlock"]);
    expect(implied("stack:admin")).toEqual(["stack:admin"]);
  });
  it("never imply stack:unlock or stack:admin, from any combination", () => {
    const all = SCOPES.filter((s) => !NEVER_IMPLIED_SCOPES.includes(s));
    for (const scope of NEVER_IMPLIED_SCOPES) {
      expect(scopeSatisfied(all, scope)).toBe(false);
      for (const targets of Object.values(SCOPE_IMPLICATIONS))
        expect(targets).not.toContain(scope);
    }
    // Neither do they imply anything themselves.
    expect(scopeSatisfied(["stack:admin", "stack:unlock"], "stack:read")).toBe(
      false,
    );
  });
  it("do not let reads imply writes, or review imply approval", () => {
    expect(scopeSatisfied(["stack:read"], "plan:create")).toBe(false);
    expect(scopeSatisfied(["plan:review"], "plan:approve")).toBe(false);
    expect(scopeSatisfied(["plan:create"], "apply:create")).toBe(false);
    expect(scopeSatisfied(["credentials:supply"], "stack:read")).toBe(false);
    expect(scopeSatisfied(["event:read"], "stack:read")).toBe(false);
  });
});

describe("authorize", () => {
  const issuer = parseIssuerSettings({
    issuer: "https://idp.example.test",
    audience: "seifert",
    canonicalId: { type: "email" },
    grants: [
      {
        claim: "repository_id",
        value: "123456789",
        stacks: ["prod-network"],
        scopes: ["plan:create"],
      },
      {
        claim: "repository_id",
        value: "123456789",
        all: [
          { claim: "ref", value: "refs/heads/main" },
          { claim: "environment", value: "production" },
        ],
        stacks: ["prod-network"],
        scopes: ["apply:create"],
      },
      {
        claim: "groups",
        value: "platform-admins",
        stacks: ["*all"],
        scopes: ["stack:read", "job:cancel", "stack:unlock"],
      },
      {
        claim: "email",
        value: "Lead@Example.test",
        stacks: ["staging"],
        scopes: ["plan:approve"],
      },
    ],
  });
  const access = (claims: Record<string, unknown>, emailTrusted = false) =>
    accessFor(issuer.grants, claims, emailTrusted);
  it("unions matching grants per stack", () => {
    const pr = access({ repository_id: "123456789", ref: "refs/pull/1/merge" });
    expect(authorize(pr, "prod-network", "plan:create")).toBe(true);
    expect(authorize(pr, "prod-network", "stack:read")).toBe(true);
    expect(authorize(pr, "prod-network", "apply:create")).toBe(false);
    expect(authorize(pr, "other", "plan:create")).toBe(false);
    const main = access({
      repository_id: "123456789",
      ref: "refs/heads/main",
      environment: "production",
    });
    expect(authorize(main, "prod-network", "apply:create")).toBe(true);
  });
  it("is type-strict and exact on stack names", () => {
    expect(access({ repository_id: 123456789 })).toEqual([]);
    const pr = access({ repository_id: "123456789" });
    expect(authorize(pr, "prod-network-2", "plan:create")).toBe(false);
    expect(authorize(pr, "Prod-network", "plan:create")).toBe(false);
  });
  it("applies *all to every stack, and only the scopes of that grant", () => {
    const admin = access({ groups: ["platform-admins"] });
    for (const stack of ["prod-network", "anything"]) {
      expect(authorize(admin, stack, "stack:unlock")).toBe(true);
      expect(authorize(admin, stack, "job:cancel")).toBe(true);
      expect(authorize(admin, stack, "stack:admin")).toBe(false);
      expect(authorize(admin, stack, "plan:create")).toBe(false);
    }
    expect(authorize(admin, "*all", "stack:read")).toBe(true);
  });
  it("does not combine scopes of one stack with the stacks of another grant", () => {
    const both = access({
      repository_id: "123456789",
      email: "lead@example.test",
      email_verified: true,
    });
    expect(authorize(both, "staging", "plan:approve")).toBe(true);
    expect(authorize(both, "staging", "plan:create")).toBe(false);
    expect(authorize(both, "prod-network", "plan:approve")).toBe(false);
  });
  it("matches email grants only when verified", () => {
    expect(access({ email: "lead@example.test" })).toEqual([]);
    expect(access({ email: "lead@example.test" }, true)).toHaveLength(1);
  });
  it("lists the stacks a scope reaches", () => {
    const pr = access({
      repository_id: "123456789",
      groups: "platform-admins",
    });
    expect(stacksAllowing(pr, "stack:read")).toBe("*all");
    expect(stacksAllowing(pr, "plan:create")).toEqual(["prod-network"]);
    expect(stacksAllowing(pr, "stack:admin")).toEqual([]);
  });
});

describe("sourceShaAllowed", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  it("passes everything when the stack does not require it", () => {
    expect(
      sourceShaAllowed({
        requireSourceShaClaim: false,
        pinnedSha: sha,
        claims: {},
      }),
    ).toBe(true);
  });
  it("requires the token's sha to equal the pinned commit", () => {
    const check = (claims: Record<string, unknown>) =>
      sourceShaAllowed({ requireSourceShaClaim: true, pinnedSha: sha, claims });
    expect(check({ sha })).toBe(true);
    expect(check({ sha: sha.toUpperCase() })).toBe(true);
    expect(check({})).toBe(false);
    expect(check({ sha: sha.replace("0", "1") })).toBe(false);
    expect(check({ sha: [sha] })).toBe(false);
    expect(check({ sha: sha.slice(0, 7) })).toBe(false);
  });
});
