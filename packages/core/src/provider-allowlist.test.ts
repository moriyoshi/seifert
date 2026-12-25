import { describe, expect, it } from "vitest";
import exclusion from "./fixtures/plan-exclusion.json" with { type: "json" };
import {
  checkLockedProviders,
  checkPlanProviders,
  checkSelectedProviders,
  DEFAULT_PROVIDER_ALLOW_LIST,
  deniedProviderEntries,
  effectiveAllowList,
  isDeniedProvider,
  providerAllowEntrySchema,
  providerObligations,
  validateProviderAllowList,
} from "./provider-allowlist.js";
import { parsedFixture, plan } from "./test-support/plans.js";

const AWS = "registry.terraform.io/hashicorp/aws";
const ARCHIVE = "registry.terraform.io/hashicorp/archive";
const EXTERNAL = "registry.terraform.io/hashicorp/external";
const HTTP = "registry.terraform.io/hashicorp/http";
const LOCAL = "registry.terraform.io/hashicorp/local";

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
          { source: LOCAL },
          { source: LOCAL, requireObligation: "nope" },
        ],
        new Set(["security"]),
      ).map((i) => i.path),
    ).toEqual([
      "providers.allow[1].source",
      "providers.allow[2].requireObligation",
      "providers.allow[3].source",
      "providers.allow[3].requireObligation",
    ]);
    expect(
      validateProviderAllowList(
        [{ source: LOCAL, requireObligation: "security" }],
        new Set(["security"]),
      ),
    ).toEqual([]);
  });
  it("refuses http and external on every stack, whatever the entry says", () => {
    expect(
      validateProviderAllowList(
        [
          { source: EXTERNAL, requireObligation: "security" },
          { source: HTTP, versions: ">= 3.0" },
          { source: ARCHIVE },
        ],
        new Set(["security"]),
      ),
    ).toEqual([
      {
        path: "providers.allow[0].source",
        message: expect.stringMatching(
          /hashicorp\/external is refused on every stack/,
        ),
      },
      {
        path: "providers.allow[1].source",
        message: expect.stringMatching(/hashicorp\/http is refused/),
      },
    ]);
    // Mirrors and forks under the same namespace and type, and the legacy namespace.
    for (const source of [
      HTTP,
      EXTERNAL,
      "registry.opentofu.org/hashicorp/http",
      "registry.opentofu.org/opentofu/external",
      "registry.terraform.io/opentofu/http",
      "registry.terraform.io/-/external",
      "mirror.example.com/hashicorp/http",
      "REGISTRY.TERRAFORM.IO/HASHICORP/HTTP",
    ])
      expect(isDeniedProvider(source), source).toBe(true);
    for (const source of [
      LOCAL,
      AWS,
      "registry.terraform.io/hashicorp/http-full",
      "registry.terraform.io/someone/http",
      "terraform.io/builtin/terraform",
    ])
      expect(isDeniedProvider(source), source).toBe(false);
    expect(
      deniedProviderEntries(
        [{ source: AWS }, { source: HTTP }],
        "stack.providers.allow",
      ).map((i) => i.path),
    ).toEqual(["stack.providers.allow[1].source"]);
    // No entry lets one through: lock file, selections and plan all refuse it.
    const allow = effectiveAllowList([{ source: HTTP }, { source: EXTERNAL }]);
    expect(
      checkLockedProviders(
        [
          { source: HTTP, version: "3.4.0", hashes: [] },
          { source: EXTERNAL, version: "2.3.0", hashes: [] },
        ],
        allow,
      ).map((i) => i.message),
    ).toEqual([
      expect.stringMatching(/hashicorp\/http is refused on every stack/),
      expect.stringMatching(/hashicorp\/external is refused on every stack/),
    ]);
    expect(
      checkSelectedProviders(new Map([[HTTP, "3.4.0"]]), allow),
    ).toHaveLength(1);
    expect(
      checkPlanProviders(
        plan([{ address: "data.http.x", actions: ["read"], provider: HTTP }]),
        allow,
      ),
    ).toHaveLength(1);
  });
  it("checks locked and selected providers, always rejecting", () => {
    const allow = effectiveAllowList([
      { source: AWS, versions: ">= 6.0, < 7.0" },
      { source: LOCAL, requireObligation: "security" },
    ]);
    const locked = [
      { source: AWS, version: "7.1.0", hashes: [] },
      { source: ARCHIVE, version: "2.0.0", hashes: [] },
      { source: LOCAL, version: "2.5.0", hashes: [] },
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
