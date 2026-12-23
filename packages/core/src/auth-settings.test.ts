import { describe, expect, it } from "vitest";
import {
  AuthSettingsError,
  authSettingsIssues,
  GITHUB_ACTIONS_ISSUER,
  parseAuthSettings,
  parseIssuerSettings,
  parseProxySettings,
} from "./auth-settings.js";
import {
  env,
  generationEnv,
  output,
  signerPublicJwks,
  variable,
} from "./deployment-model.js";

const grants = [
  { claim: "sub", value: "u", stacks: ["net"], scopes: ["stack:read"] },
];
const KEY = { kty: "EC", crv: "P-256", x: "x", y: "y", kid: "k" };
const plain = (extra: Record<string, unknown> = {}) => ({
  issuer: "https://idp.example.test",
  audience: "seifert",
  canonicalId: { type: "email" },
  grants,
  ...extra,
});
/** The path and message of the problem `fn` throws. */
function problem(fn: () => unknown): { path: string; detail: string } {
  try {
    fn();
  } catch (error) {
    if (error instanceof AuthSettingsError)
      return { path: error.path, detail: error.detail };
    throw error;
  }
  throw new Error("expected an AuthSettingsError");
}
const issuerProblem = (raw: Record<string, unknown>, deploymentName?: string) =>
  problem(() =>
    parseIssuerSettings(
      raw,
      "issuers.0",
      deploymentName ? { deploymentName } : {},
    ),
  );
const proxyProblem = (raw: Record<string, unknown>) =>
  problem(() => parseProxySettings(raw));

describe("issuers", () => {
  it("are at most 20 and distinct, and name the duplicate's path", () => {
    const many = Array.from({ length: 21 }, (_, i) =>
      plain({ issuer: `https://idp${i}.example.test` }),
    );
    expect(problem(() => parseAuthSettings({ issuers: many }))).toMatchObject({
      path: "issuers",
    });
    expect(
      problem(() => parseAuthSettings({ issuers: [plain(), plain()] })),
    ).toEqual({
      path: "issuers.1.issuer",
      detail:
        "Issuers must be distinct: https://idp.example.test is also issuers.0",
    });
  });
  it("take RS256, ES256 and PS256 only", () => {
    for (const bad of [["none"], ["HS256"], ["RS384"], ["ES384"], []])
      expect(issuerProblem(plain({ algorithms: bad })).path).toBe(
        "issuers.0.algorithms",
      );
    expect(
      parseIssuerSettings(plain({ algorithms: ["PS256", "ES256", "PS256"] }))
        .algorithms,
    ).toEqual(["PS256", "ES256"]);
  });
  it("require HTTPS (HTTP on loopback only), an audience, grants and a canonical ID rule", () => {
    expect(issuerProblem(plain({ issuer: "http://idp.example.test" }))).toEqual(
      {
        path: "issuers.0.issuer",
        detail: "Must be an HTTPS URL",
      },
    );
    expect(
      parseIssuerSettings(plain({ issuer: "http://localhost:8080" })).issuer,
    ).toBe("http://localhost:8080");
    expect(
      issuerProblem(plain({ issuer: "https://idp.example.test/?a" })).detail,
    ).toMatch(/query/);
    expect(issuerProblem(plain({ audience: undefined })).path).toBe(
      "issuers.0.audience",
    );
    expect(issuerProblem(plain({ grants: [] })).path).toBe("issuers.0.grants");
    expect(issuerProblem(plain({ canonicalId: undefined }))).toMatchObject({
      path: "issuers.0.canonicalId",
      detail: expect.stringMatching(/Required for an issuer without a preset/),
    });
    expect(issuerProblem(plain({ extra: 1 }))).toEqual({
      path: "issuers.0.extra",
      detail: "Unknown setting",
    });
    expect(
      issuerProblem(
        plain({ jwks: { keys: [KEY] }, jwksUri: "https://k.test/" }),
      ).detail,
    ).toMatch(/not both/);
  });
  it("bound lifetimes, the clock skew and notBefore", () => {
    for (const bad of [59, 30 * 24 * 3600 + 1, 1.5])
      expect(issuerProblem(plain({ maxLifetimeSec: bad })).path).toBe(
        "issuers.0.maxLifetimeSec",
      );
    for (const bad of [-1, 301, 1.5, "10", null])
      expect(issuerProblem(plain({ clockSkewSec: bad })).path).toBe(
        "issuers.0.clockSkewSec",
      );
    expect(parseIssuerSettings(plain({ clockSkewSec: 0 })).clockSkewSec).toBe(
      0,
    );
    expect(
      parseIssuerSettings(plain({ notBefore: "2025-01-01T00:00:00Z" }))
        .notBefore,
    ).toBe(1735689600);
    expect(issuerProblem(plain({ notBefore: "soon" })).path).toBe(
      "issuers.0.notBefore",
    );
  });
  it("parse idempotently: a resolved issuer parses to itself", () => {
    for (const raw of [
      plain(),
      { preset: "github-actions", audience: "a", grants },
      { preset: "seifert", jwks: { keys: [KEY] }, grants },
    ]) {
      const once = parseIssuerSettings(raw, "issuers.0", {
        deploymentName: "acme",
      });
      expect(
        parseIssuerSettings(once, "issuers.0", { deploymentName: "acme" }),
      ).toEqual(once);
    }
  });
});

describe("issuer presets", () => {
  it("github-actions: fixed issuer, RS256, repository_id IDs, workload actors, audience required", () => {
    const gha = parseIssuerSettings({
      preset: "github-actions",
      audience: "a",
      grants,
    });
    expect(gha).toMatchObject({
      issuer: GITHUB_ACTIONS_ISSUER,
      algorithms: ["RS256"],
      canonicalId: {
        type: "claim",
        claim: "repository_id",
        prefix: "gha:repo/",
      },
      actors: [
        { claim: "iss", value: GITHUB_ACTIONS_ISSUER, actor: "workload" },
      ],
    });
    expect(gha.jwks).toBeUndefined();
    expect(issuerProblem({ preset: "github-actions", grants })).toEqual({
      path: "issuers.0.audience",
      detail:
        "Required for the github-actions preset: set the audience your CI job requests",
    });
    // Explicit actor rules replace the default.
    expect(
      parseIssuerSettings({
        preset: "github-actions",
        audience: "a",
        grants,
        actors: [{ claim: "repository_id", value: "9", actor: "ai" }],
      }).actors,
    ).toEqual([{ claim: "repository_id", value: "9", actor: "ai" }]);
  });
  it("gitlab: an explicit issuer, project_id IDs", () => {
    expect(
      issuerProblem({ preset: "gitlab", audience: "a", grants }).path,
    ).toBe("issuers.0.issuer");
    expect(
      parseIssuerSettings({
        preset: "gitlab",
        issuer: "https://gitlab.example.test",
        audience: "a",
        grants,
      }),
    ).toMatchObject({
      algorithms: ["RS256"],
      canonicalId: {
        type: "claim",
        claim: "project_id",
        prefix: "gitlab:project/",
      },
      actors: [
        {
          claim: "iss",
          value: "https://gitlab.example.test",
          actor: "workload",
        },
      ],
    });
  });
  it("seifert: the deployment's own issuer, inline keys, ES256, bounded lifetime, sub as the ID", () => {
    const own = parseIssuerSettings(
      { preset: "seifert", jwks: { keys: [KEY] }, grants },
      "issuers.0",
      { deploymentName: "acme" },
    );
    expect(own).toMatchObject({
      issuer: "seifert:acme",
      audience: "seifert",
      algorithms: ["ES256"],
      maxLifetimeSec: 3600,
      canonicalId: { type: "claim", claim: "sub" },
      actors: [],
    });
    const seifert = (extra: Record<string, unknown>) => ({
      preset: "seifert",
      jwks: { keys: [KEY] },
      grants,
      ...extra,
    });
    expect(issuerProblem(seifert({ issuer: "seifert:other" }), "acme")).toEqual(
      {
        path: "issuers.0.issuer",
        detail:
          "Must be seifert:acme: the seifert preset trusts this deployment's own tokens only",
      },
    );
    expect(issuerProblem(seifert({ issuer: "https://x.test" })).path).toBe(
      "issuers.0.issuer",
    );
    expect(issuerProblem(seifert({ jwks: undefined }), "acme").path).toBe(
      "issuers.0.jwks",
    );
    expect(issuerProblem(seifert({ algorithms: ["RS256"] }), "acme").path).toBe(
      "issuers.0.algorithms",
    );
    expect(issuerProblem(seifert({ maxLifetimeSec: 86401 }), "acme").path).toBe(
      "issuers.0.maxLifetimeSec",
    );
    expect(issuerProblem(seifert({ audienceClaim: "cid" }), "acme").path).toBe(
      "issuers.0.audienceClaim",
    );
    expect(
      issuerProblem(seifert({ tokenUse: { claim: "a", value: "b" } }), "acme")
        .path,
    ).toBe("issuers.0.tokenUse");
    expect(issuerProblem(seifert({ grants: undefined }), "acme").path).toBe(
      "issuers.0.grants",
    );
  });
  it("rejects unknown presets", () => {
    expect(issuerProblem(plain({ preset: "supabase" })).path).toBe(
      "issuers.0.preset",
    );
  });
});

describe("canonicalId and actors rules", () => {
  it("email rules may name the claim and the verification claim", () => {
    expect(
      parseIssuerSettings(
        plain({
          canonicalId: {
            type: "email",
            claim: ["user", "email"],
            verified: ["user", "email_verified"],
          },
        }),
      ).canonicalId,
    ).toEqual({
      type: "email",
      claim: ["user", "email"],
      verified: ["user", "email_verified"],
    });
  });
  it("claim rules need a namespace prefix that is not email:, except for the seifert preset", () => {
    const rule = (canonicalId: unknown) => plain({ canonicalId });
    expect(issuerProblem(rule({ type: "claim", claim: "sub" })).path).toBe(
      "issuers.0.canonicalId.prefix",
    );
    expect(
      issuerProblem(rule({ type: "claim", claim: "sub", prefix: "Okta:" }))
        .path,
    ).toBe("issuers.0.canonicalId.prefix");
    expect(
      issuerProblem(rule({ type: "claim", claim: "sub", prefix: "okta" })).path,
    ).toBe("issuers.0.canonicalId.prefix");
    expect(
      issuerProblem(
        rule({ type: "claim", claim: "preferred_username", prefix: "email:" }),
      ).detail,
    ).toMatch(/reserved for the email rule/);
    expect(issuerProblem(rule({ type: "sub" })).path).toBe(
      "issuers.0.canonicalId.type",
    );
    expect(issuerProblem(rule({ type: "email", prefix: "x:" })).path).toBe(
      "issuers.0.canonicalId.prefix",
    );
    expect(
      parseIssuerSettings(
        rule({ type: "claim", claim: "sub", prefix: "okta:user/" }),
      ).canonicalId,
    ).toEqual({ type: "claim", claim: "sub", prefix: "okta:user/" });
  });
  it("actor rules are grant-style conditions with a known actor", () => {
    const actors = (list: unknown) => plain({ actors: list });
    expect(issuerProblem(actors([{ actor: "human" }])).detail).toMatch(
      /Needs claim and value, or all/,
    );
    expect(
      issuerProblem(actors([{ claim: "sub", value: "u", actor: "robot" }]))
        .path,
    ).toBe("issuers.0.actors.0.actor");
    expect(
      issuerProblem(actors([{ claim: "sub", value: "u*", actor: "ai" }])).path,
    ).toBe("issuers.0.actors.0.value");
    expect(issuerProblem(actors({})).path).toBe("issuers.0.actors");
    expect(
      parseIssuerSettings(
        actors([
          { claim: "groups", value: "agents", actor: "ai" },
          { all: [{ claim: "email_verified", value: true }], actor: "human" },
        ]),
      ).actors,
    ).toHaveLength(2);
  });
});

describe("proxyAuth presets", () => {
  const ALB =
    "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/app/web/0123456789abcdef";
  const VAI =
    "arn:aws:ec2:eu-west-1:123456789012:verified-access-instance/vai-0123456789abcdef0";
  const email = { type: "email" };
  it("aws-alb: bound by the signer, which also gives the key URL's region", () => {
    expect(
      proxyProblem({ preset: "aws-alb", grants, canonicalId: email }).path,
    ).toBe("proxyAuth.signer");
    expect(
      proxyProblem({
        preset: "aws-alb",
        signer: "lb-1",
        grants,
        canonicalId: email,
      }).path,
    ).toBe("proxyAuth.keyUrl");
    expect(
      proxyProblem({
        preset: "aws-alb",
        signer: ALB,
        audience: "x",
        grants,
        canonicalId: email,
      }).path,
    ).toBe("proxyAuth.audience");
    expect(proxyProblem({ preset: "aws-alb", signer: ALB, grants }).path).toBe(
      "proxyAuth.canonicalId",
    );
    expect(
      proxyProblem({
        preset: "aws-alb",
        signer: ALB,
        algorithms: ["RS256"],
        grants,
        canonicalId: email,
      }).path,
    ).toBe("proxyAuth.algorithms");
    expect(
      parseProxySettings({
        preset: "aws-alb",
        signer: ALB,
        grants,
        canonicalId: email,
      }),
    ).toMatchObject({ preset: "aws-alb", signer: ALB, actors: [] });
  });
  it("aws-verified-access: a signer, and a region unless the signer is an instance ARN", () => {
    const ava = (extra: Record<string, unknown>) => ({
      preset: "aws-verified-access",
      grants,
      canonicalId: email,
      ...extra,
    });
    expect(proxyProblem(ava({})).path).toBe("proxyAuth.signer");
    expect(proxyProblem(ava({ signer: "vai-0123456789abcdef0" })).path).toBe(
      "proxyAuth.region",
    );
    expect(proxyProblem(ava({ signer: "vai-1", region: "nowhere" })).path).toBe(
      "proxyAuth.region",
    );
    expect(
      parseProxySettings(ava({ signer: "vai-1", region: "eu-west-1" })).region,
    ).toBe("eu-west-1");
    expect(parseProxySettings(ava({ signer: VAI })).signer).toBe(VAI);
    expect(
      parseProxySettings(
        ava({ signer: "vai-1", keyUrl: "https://keys.example.test/{kid}" }),
      ).keyUrl,
    ).toBe("https://keys.example.test/{kid}");
    expect(proxyProblem(ava({ signer: VAI, algorithms: ["PS256"] })).path).toBe(
      "proxyAuth.algorithms",
    );
    expect(
      proxyProblem({
        preset: "google-iap",
        region: "eu-west-1",
        audience: "a",
        grants,
      }).path,
    ).toBe("proxyAuth.region");
  });
  it("google-iap, cloudflare-access, pomerium: an audience, email IDs by default", () => {
    for (const preset of ["google-iap", "cloudflare-access", "pomerium"]) {
      expect(proxyProblem({ preset, team: "acme", grants }).path).toBe(
        "proxyAuth.audience",
      );
      expect(
        parseProxySettings({ preset, team: "acme", audience: "a", grants })
          .canonicalId,
      ).toEqual({ type: "email" });
    }
    expect(
      proxyProblem({ preset: "cloudflare-access", audience: "a", grants }).path,
    ).toBe("proxyAuth.team");
    expect(
      proxyProblem({
        preset: "cloudflare-access",
        team: "a.b",
        audience: "a",
        grants,
      }).path,
    ).toBe("proxyAuth.team");
  });
  it("generic: a header, keys and a canonical ID rule", () => {
    const generic = (extra: Record<string, unknown>) => ({
      audience: "a",
      grants,
      canonicalId: email,
      ...extra,
    });
    expect(proxyProblem(generic({})).path).toBe("proxyAuth.header");
    expect(proxyProblem(generic({ header: "x-assert" })).path).toBe(
      "proxyAuth",
    );
    expect(
      proxyProblem(generic({ header: "authorization", jwks: { keys: [KEY] } }))
        .path,
    ).toBe("proxyAuth.header");
    expect(
      proxyProblem(generic({ header: "x-assert", keyUrl: "https://k.test/" }))
        .detail,
    ).toBe("Needs a {kid} placeholder");
    expect(
      parseProxySettings(generic({ header: "X-Assert", jwks: { keys: [KEY] } }))
        .header,
    ).toBe("x-assert");
  });
  it("rejects unsigned headers and unknown presets", () => {
    expect(proxyProblem({ kind: "unsigned", grants }).path).toBe(
      "proxyAuth.kind",
    );
    expect(proxyProblem({ preset: "oauth2-proxy", grants }).path).toBe(
      "proxyAuth.preset",
    );
  });
});

describe("deployment validation", () => {
  const deployment = (extra: Record<string, unknown>) => ({
    name: "acme",
    variables: { AUD: { type: "string" as const, sensitive: false } },
    ...extra,
  });
  it("reports nothing without authentication settings", () => {
    expect(authSettingsIssues(deployment({}))).toEqual([]);
  });
  it("names the setting's path", () => {
    expect(
      authSettingsIssues(
        deployment({ issuers: [plain(), plain({ audience: "" })] }),
      ),
    ).toEqual([
      {
        path: "issuers.1.audience",
        message: "Must be a non-empty string of at most 512 characters",
      },
    ]);
    expect(
      authSettingsIssues(
        deployment({ proxyAuth: { preset: "aws-alb", grants } }),
      ),
    ).toEqual([
      {
        path: "proxyAuth.signer",
        message:
          "Required for aws-alb: the load balancer ARN the assertion's signer field must equal",
      },
    ]);
  });
  it("accepts declared variables and runtime environment references", () => {
    expect(
      authSettingsIssues(
        deployment({
          issuers: [plain({ audience: variable("AUD"), issuer: env("IDP") })],
          proxyAuth: {
            preset: "aws-alb",
            signer: variable("AUD"),
            grants,
            canonicalId: { type: "email" },
          },
        }),
      ),
    ).toEqual([]);
    expect(
      authSettingsIssues(
        deployment({ issuers: [plain({ audience: variable("NOPE") })] }),
      ),
    ).toEqual([
      { path: "issuers.0.audience", message: "Unknown variable NOPE" },
    ]);
    expect(
      authSettingsIssues(
        deployment({ issuers: [plain({ audience: generationEnv("AUD") })] }),
      ),
    ).toEqual([
      {
        path: "issuers.0.audience",
        message:
          "Authentication settings take runtime environment references only",
      },
    ]);
  });
  it("lets the seifert preset take the signer's public key set, only with a signer", () => {
    const seifert = { preset: "seifert", jwks: signerPublicJwks(), grants };
    expect(authSettingsIssues(deployment({ issuers: [seifert] }))).toEqual([
      {
        path: "issuers.0.jwks",
        message: "signerPublicJwks() needs the deployment's signer selection",
      },
    ]);
    expect(
      authSettingsIssues(
        deployment({ issuers: [seifert], signer: {} as never }),
      ),
    ).toEqual([]);
    expect(
      authSettingsIssues(
        deployment({
          issuers: [{ ...seifert, audience: output("signer", "public_jwks") }],
          signer: {} as never,
        }),
      ),
    ).toEqual([
      {
        path: "issuers.0.audience",
        message:
          "Only an issuer's jwks may reference a module output, and only signerPublicJwks()",
      },
    ]);
    expect(
      authSettingsIssues(
        deployment({
          issuers: [{ ...seifert, issuer: "seifert:other" }],
          signer: {} as never,
        }),
      ),
    ).toEqual([
      {
        path: "issuers.0.issuer",
        message:
          "Must be seifert:acme: the seifert preset trusts this deployment's own tokens only",
      },
    ]);
  });
});
