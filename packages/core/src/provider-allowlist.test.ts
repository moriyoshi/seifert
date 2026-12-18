import { describe, expect, it } from "vitest";
import exclusion from "./fixtures/plan-exclusion.json" with { type: "json" };
import {
  checkLockedProviders,
  checkPlanProviders,
  checkSelectedProviders,
  DEFAULT_PROVIDER_ALLOW_LIST,
  effectiveAllowList,
  providerAllowEntrySchema,
  providerObligations,
  validateProviderAllowList,
} from "./provider-allowlist.js";
import { parsedFixture, plan } from "./test-support/plans.js";

const AWS = "registry.terraform.io/hashicorp/aws";
const ARCHIVE = "registry.terraform.io/hashicorp/archive";
const EXTERNAL = "registry.terraform.io/hashicorp/external";

describe("provider allow-list", () => {
  it("defaults to aws, random, time and tls", () => {
    expect(DEFAULT_PROVIDER_ALLOW_LIST.map((e) => e.source)).toEqual([
      AWS,
      "registry.terraform.io/hashicorp/random",
      "registry.terraform.io/hashicorp/time",
      "registry.terraform.io/hashicorp/tls",
    ]);
  });
  it("validates entries", () => {
    expect(
      providerAllowEntrySchema.safeParse({ source: "hashicorp/aws" }).success,
    ).toBe(false);
    expect(
      providerAllowEntrySchema.safeParse({ source: AWS, versions: ">= x" })
        .success,
    ).toBe(false);
    expect(
      providerAllowEntrySchema.safeParse({ source: AWS, extra: 1 }).success,
    ).toBe(false);
    expect(
      validateProviderAllowList(
        [
          { source: ARCHIVE },
          { source: ARCHIVE },
          { source: EXTERNAL },
          {
            source: "registry.terraform.io/hashicorp/http",
            requireObligation: "nope",
          },
        ],
        new Set(["security"]),
      ).map((i) => i.path),
    ).toEqual([
      "providers.allow[1].source",
      "providers.allow[2].requireObligation",
      "providers.allow[3].requireObligation",
    ]);
    expect(
      validateProviderAllowList(
        [{ source: EXTERNAL, requireObligation: "security" }],
        new Set(["security"]),
      ),
    ).toEqual([]);
  });
  it("checks locked and selected providers, always rejecting", () => {
    const allow = effectiveAllowList([
      { source: AWS, versions: ">= 6.0, < 7.0" },
      { source: EXTERNAL, requireObligation: "security" },
    ]);
    const locked = [
      { source: AWS, version: "7.1.0", hashes: [] },
      { source: ARCHIVE, version: "2.0.0", hashes: [] },
      { source: EXTERNAL, version: "2.3.0", hashes: [] },
      {
        source: "registry.terraform.io/hashicorp/random",
        version: "3.0.0-beta",
        hashes: [],
      },
    ];
    expect(checkLockedProviders(locked, allow).map((i) => i.message)).toEqual([
      `provider ${AWS} 7.1.0 is outside the allowed versions >= 6.0, < 7.0`,
      `provider ${ARCHIVE} is not on the stack's allow-list`,
    ]);
    expect(providerObligations(locked, allow)).toEqual(["security"]);
    expect(
      checkSelectedProviders(
        new Map([
          [AWS, "6.2.0"],
          ["terraform.io/builtin/terraform", "1.15.8"],
          [ARCHIVE, "2.0.0"],
        ]),
        allow,
      ).map((i) => i.path),
    ).toEqual([`providerSelections["${ARCHIVE}"]`]);
  });
  it("checks the providers a plan uses", () => {
    const allow = effectiveAllowList([]);
    expect(checkPlanProviders(parsedFixture(exclusion), allow)).toEqual([]);
    const p = plan([
      { address: "archive_file.a", actions: ["create"], provider: ARCHIVE },
      { address: "aws_s3_bucket.b", actions: ["create"] },
    ]);
    expect(checkPlanProviders(p, allow).map((i) => i.message)).toEqual([
      `provider ${ARCHIVE} is not on the stack's allow-list`,
    ]);
  });
});
