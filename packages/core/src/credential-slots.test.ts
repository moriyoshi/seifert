import { describe, expect, it } from "vitest";
import { approvalPolicySchema } from "./approval-policy.js";
import {
  boundPrincipal,
  type CredentialSlot,
  credentialsContext,
  credentialTimeoutMs,
  expiryIssue,
  lentCredentialsSchema,
  parseCallerArn,
  principalBindingSchema,
  slotsStatus,
  supplierIssues,
} from "./credential-slots.js";
import type { CredentialRecord, PrincipalSnapshot } from "./store.js";

const sso = (session: string, set = "AdminAccess") =>
  `arn:aws:sts::111111111111:assumed-role/AWSReservedSSO_${set}_0123456789abcdef/${session}`;
const binding = (input: unknown) => principalBindingSchema.parse(input);

describe("principal binding", () => {
  it("parses caller ARNs", () => {
    expect(parseCallerArn(sso("alice@example.com"))).toEqual({
      kind: "assumed-role",
      account: "111111111111",
      role: "AWSReservedSSO_AdminAccess_0123456789abcdef",
      session: "alice@example.com",
    });
    expect(
      parseCallerArn("arn:aws:iam::111111111111:user/team/bob"),
    ).toMatchObject({ kind: "user", name: "bob" });
    expect(parseCallerArn("arn:aws:iam::111111111111:root")).toMatchObject({
      kind: "root",
    });
    expect(parseCallerArn("not an arn")).toBeUndefined();
  });

  it("binds Identity Center sessions to email canonical IDs", () => {
    const b = binding("identity-center");
    expect(boundPrincipal(b, sso("Alice@Example.com"))).toEqual({
      ok: true,
      canonicalId: "email:alice@example.com",
    });
    // Not a permission-set role, not an assumed role, not an address.
    expect(
      boundPrincipal(b, "arn:aws:sts::111111111111:assumed-role/Admin/alice"),
    ).toMatchObject({ ok: false });
    expect(
      boundPrincipal(b, "arn:aws:iam::111111111111:user/alice"),
    ).toMatchObject({ ok: false });
    expect(boundPrincipal(b, sso("alice"))).toMatchObject({ ok: false });
    expect(boundPrincipal(b, "arn:aws:iam::111111111111:root")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("root"),
    });
  });

  it("maps Identity Center user names with a prefix and limits permission sets", () => {
    const b = binding({
      type: "identity-center",
      canonicalId: { type: "prefix", prefix: "idc:" },
      permissionSets: ["Deployer"],
    });
    expect(boundPrincipal(b, sso("alice", "Deployer"))).toEqual({
      ok: true,
      canonicalId: "idc:alice",
    });
    expect(boundPrincipal(b, sso("alice", "AdminAccess"))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("AdminAccess"),
    });
    expect(() =>
      binding({
        type: "identity-center",
        canonicalId: { type: "prefix", prefix: "email:" },
      }),
    ).toThrow();
  });

  it("binds listed ARNs only under a mapping", () => {
    const b = binding({
      type: "mapping",
      principals: {
        "email:alice@example.com": ["arn:aws:iam::111111111111:user/alice"],
      },
    });
    expect(boundPrincipal(b, "arn:aws:iam::111111111111:user/alice")).toEqual({
      ok: true,
      canonicalId: "email:alice@example.com",
    });
    expect(
      boundPrincipal(b, "arn:aws:iam::111111111111:user/mallory"),
    ).toMatchObject({ ok: false });
    expect(() => binding({ type: "mapping", principals: {} })).toThrow();
    expect(() => binding("none")).toThrow();
  });
});

const slot = (overrides: Partial<CredentialSlot> = {}): CredentialSlot => ({
  id: "prod",
  accountId: "111111111111",
  mode: "assume",
  roleArn: "arn:aws:iam::111111111111:role/apply",
  suppliedBy: { obligations: ["platform"] },
  actor: "human",
  principalBinding: { type: "identity-center", canonicalId: { type: "email" } },
  minRemainingMs: 30 * 60_000,
  ...overrides,
});
const principal = (
  overrides: Partial<PrincipalSnapshot> = {},
): PrincipalSnapshot => ({
  kind: "oidc",
  issuer: "https://idp",
  subject: "alice",
  canonicalId: "email:alice@example.com",
  actor: "human",
  claims: { groups: ["platform"] },
  ...overrides,
});
const policy = approvalPolicySchema.parse({
  stages: [
    {
      name: "owners",
      obligations: [
        {
          id: "platform",
          scope: "all",
          require: {
            human: 1,
            grants: [{ claim: "groups", value: "platform" }],
          },
        },
      ],
    },
  ],
});

describe("suppliers", () => {
  it("are principals eligible for a suppliedBy obligation, of the slot's actor", () => {
    const input = { slot: slot(), policy, requester: "email:req@example.com" };
    expect(supplierIssues({ ...input, principal: principal() })).toEqual([]);
    expect(
      supplierIssues({ ...input, principal: principal({ claims: {} }) }),
    ).toHaveLength(1);
    expect(
      supplierIssues({ ...input, principal: principal({ actor: "ai" }) }),
    ).toEqual([expect.stringContaining("human")]);
    // A principal the binding can never map a caller to is refused up front.
    expect(
      supplierIssues({
        ...input,
        principal: principal({ canonicalId: "gha:repo/1" }),
      }),
    ).toEqual([expect.stringContaining("principal binding")]);
    expect(
      supplierIssues({
        ...input,
        slot: slot({
          principalBinding: {
            type: "mapping",
            principals: {
              "email:bob@example.com": ["arn:aws:iam::111111111111:user/bob"],
            },
          },
        }),
        principal: principal(),
      }),
    ).toEqual([expect.stringContaining("principal binding")]);
    // Eligibility's reason wins: the requester outside the binding hears separation of duties.
    expect(
      supplierIssues({
        ...input,
        requester: "gha:repo/1",
        principal: principal({ canonicalId: "gha:repo/1" }),
      }),
    ).toEqual([expect.stringContaining("separation of duties")]);
    // Separation of duties: the requester supplies nothing.
    expect(
      supplierIssues({
        ...input,
        requester: "email:alice@example.com",
        principal: principal(),
      }),
    ).toEqual([expect.stringContaining("separation of duties")]);
    expect(
      supplierIssues({
        slot: slot({ suppliedBy: undefined }),
        policy: "none",
        requester: "x",
        principal: principal(),
      }),
    ).toEqual([]);
  });
});

describe("expiry and arming", () => {
  const now = 1_000_000_000_000;
  const record = (slotId: string, expiresAt: number): CredentialRecord => ({
    planId: "p1",
    slot: slotId,
    planJobId: "j1",
    mode: "assume",
    accountId: "111111111111",
    ciphertext: "c",
    principal: principal(),
    callerArn: sso("alice@example.com"),
    suppliedAt: now,
    expiresAt,
  });

  it("refuses credentials that would not last minRemaining or claim too much", () => {
    expect(expiryIssue(slot(), now + 31 * 60_000, now)).toBeUndefined();
    expect(expiryIssue(slot(), now + 29 * 60_000, now)).toContain(
      "minRemaining",
    );
    expect(expiryIssue(slot(), now + 40 * 3_600_000, now)).toContain("36");
  });

  it("is met when every slot holds lasting credentials, until the first deadline", () => {
    const slots = [slot(), slot({ id: "dns", minRemainingMs: 60 * 60_000 })];
    const none = slotsStatus(slots, new Map(), now);
    expect(none).toEqual({ met: false, missing: ["prod", "dns"] });
    const status = slotsStatus(
      slots,
      new Map([
        ["prod", record("prod", now + 2 * 3_600_000)],
        ["dns", record("dns", now + 3 * 3_600_000)],
      ]),
      now,
    );
    expect(status).toEqual({
      met: true,
      missing: [],
      deadline: now + 2 * 3_600_000 - 30 * 60_000,
      expiresAt: now + 2 * 3_600_000,
    });
    const short = slotsStatus(
      slots,
      new Map([
        ["prod", record("prod", now + 10 * 60_000)],
        ["dns", record("dns", now + 3 * 3_600_000)],
      ]),
      now,
    );
    expect(short).toMatchObject({ met: false, missing: ["prod"] });
    expect(credentialTimeoutMs(now + 3_600_000, now)).toBe(55 * 60_000);
  });
});

describe("lent credentials", () => {
  it("are temporary credentials only", () => {
    const valid = {
      accessKeyId: "ASIAEXAMPLEEXAMPLE00",
      secretAccessKey: "s".repeat(40),
      sessionToken: "t".repeat(400),
      expiration: "2026-12-25T12:00:00Z",
    };
    expect(lentCredentialsSchema.safeParse(valid).success).toBe(true);
    expect(
      lentCredentialsSchema.safeParse({
        ...valid,
        accessKeyId: "AKIAEXAMPLEEXAMPLE00",
      }).success,
    ).toBe(false);
    const { sessionToken: _t, ...noToken } = valid;
    expect(lentCredentialsSchema.safeParse(noToken).success).toBe(false);
  });

  it("are encrypted under the plan job's ID, the plan, the slot and the supplier", () => {
    expect(
      credentialsContext({
        planJobId: "job1",
        planId: "plan1",
        slot: "prod",
        principal: "email:alice@example.com",
      }),
    ).toEqual({
      jobId: "job1",
      purpose: "credentials",
      planId: "plan1",
      slot: "prod",
      principal: "email:alice@example.com",
    });
  });
});
