// Adapted from errtraq (https://github.com/moriyoshi/errtraq) packages/testing/src/auth-api.test.ts and
// auth-issuers.test.ts at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1, for Seifert's two entry points,
// principals and stack grants. See THIRD_PARTY_NOTICES.md.
import {
  type AuthSettings,
  GITHUB_ACTIONS_ISSUER,
  generateSeifertKeyPair,
  parseAuthSettings,
  type SeifertKeyPair,
  signJwt,
} from "@moriyoshi/seifert-core";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type AuthResult,
  CSRF_HEADER,
  createAuthenticator,
  csrfAllowed,
  csrfRequired,
} from "./auth.js";
import type { FetchLike } from "./jwt.js";
import {
  fakeFetch,
  generateKey,
  mint,
  NOW,
  pemOf,
  type TestKey,
  unsignedToken,
} from "./test-support/jwt-fixtures.js";

const ISS = "https://idp.example.test";
let rsa: TestKey;
let rsa2: TestKey;
let ec: TestKey;
let ec384: TestKey;
let seifertKeys: SeifertKeyPair;
beforeAll(async () => {
  rsa = await generateKey("RS256", "rsa-1");
  rsa2 = await generateKey("RS256", "rsa-2");
  ec = await generateKey("ES256", "ec-1");
  ec384 = await generateKey("ES384", "ec384-1");
  seifertKeys = await generateSeifertKeyPair();
});

const claims = (extra: Record<string, unknown> = {}) => ({
  iss: ISS,
  aud: "seifert",
  sub: "user-1",
  email: "Alice@Example.test",
  email_verified: true,
  groups: ["platform"],
  iat: NOW - 5,
  exp: NOW + 300,
  ...extra,
});
const humanIssuer = (extra: Record<string, unknown> = {}) => ({
  issuer: ISS,
  audience: "seifert",
  jwks: { keys: [rsa.publicJwk] },
  canonicalId: { type: "email" },
  actors: [
    { claim: "groups", value: "agents", actor: "ai" },
    { claim: "groups", value: "platform", actor: "human" },
  ],
  grants: [
    {
      claim: "groups",
      value: "platform",
      stacks: ["net"],
      scopes: ["plan:approve"],
    },
    {
      claim: "groups",
      value: "admins",
      stacks: ["*all"],
      scopes: ["stack:unlock"],
    },
  ],
  ...extra,
});
const settings = (raw: Record<string, unknown>): AuthSettings =>
  parseAuthSettings(raw, { deploymentName: "acme" });
const api = (raw: Record<string, unknown>, fetchFn?: FetchLike) =>
  createAuthenticator({
    entry: "api",
    settings: settings(raw),
    now: () => NOW,
    ...(fetchFn ? { fetch: fetchFn } : {}),
  });
const dashboard = (proxyAuth: Record<string, unknown>, fetchFn?: FetchLike) =>
  createAuthenticator({
    entry: "dashboard",
    settings: settings({ proxyAuth }),
    now: () => NOW,
    ...(fetchFn ? { fetch: fetchFn } : {}),
  });
const request = (
  headers: Record<string, string> = {},
  init: RequestInit = {},
) =>
  new Request("https://seifert.example.test/api/stacks", { ...init, headers });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const status = (result: AuthResult) => (result.ok ? 200 : result.status);
function principalOf(result: AuthResult) {
  if (!result.ok) throw new Error(`not authenticated: ${result.detail}`);
  return result.principal;
}

describe("API entry point: Bearer JWTs", () => {
  it("builds a principal: kind, issuer, subject, canonical ID, actor, frozen claims", async () => {
    const auth = api({ issuers: [humanIssuer()] });
    const result = await auth(request(bearer(await mint(rsa, claims()))));
    const principal = principalOf(result);
    expect(principal).toMatchObject({
      kind: "oidc",
      issuer: ISS,
      subject: "user-1",
      canonicalId: "email:alice@example.test",
      actor: "human",
      claims: { sub: "user-1", groups: ["platform"] },
    });
    expect(Object.isFrozen(principal.claims)).toBe(true);
    expect(Object.isFrozen(principal.claims.groups)).toBe(true);
    expect(result.ok && result.access).toEqual([
      { stacks: ["net"], scopes: ["plan:approve"] },
    ]);
  });
  it("verifies each token with the issuer its iss names, and never with another's keys", async () => {
    const auth = api({
      issuers: [
        humanIssuer({
          issuer: "https://a.test",
          jwks: { keys: [rsa.publicJwk] },
        }),
        humanIssuer({
          issuer: "https://b.test",
          jwks: { keys: [rsa2.publicJwk] },
        }),
      ],
    });
    const at = (key: TestKey, iss: string) =>
      mint(key, claims({ iss }))
        .then((t) => auth(request(bearer(t))))
        .then(status);
    expect(await at(rsa, "https://a.test")).toBe(200);
    expect(await at(rsa2, "https://b.test")).toBe(200);
    expect(await at(rsa2, "https://a.test")).toBe(401);
    // Unknown iss: 401, even when the signature would verify under a configured key.
    expect(await at(rsa, "https://c.test")).toBe(401);
  });
  it("answers 401 with a fixed message to forged, expired, mis-addressed and unsigned tokens", async () => {
    const auth = api({ issuers: [humanIssuer()] });
    for (const token of [
      await mint(rsa, claims(), { tamper: true }),
      await mint(rsa, claims({ exp: NOW - 1000 })),
      await mint(rsa, claims({ nbf: NOW + 1000 })),
      await mint(rsa, claims({ aud: "other" })),
      await mint(rsa, claims({ iat: NOW - 90000, exp: NOW + 300 })),
      unsignedToken("none", claims()),
      unsignedToken("HS256", claims()),
      "nope",
      "a.b",
    ]) {
      const result = await auth(request(bearer(token)));
      expect(result).toEqual({
        ok: false,
        status: 401,
        detail: "Invalid token",
      });
    }
    expect(await auth(request())).toEqual({
      ok: false,
      status: 401,
      detail: "Authentication required",
    });
  });
  it("answers 403 when no grant matches, 401 when the canonical ID or sub is missing", async () => {
    const auth = api({ issuers: [humanIssuer()] });
    const check = async (extra: Record<string, unknown>) =>
      status(await auth(request(bearer(await mint(rsa, claims(extra))))));
    expect(await check({ groups: ["visitors"] })).toBe(403);
    expect(await check({ email_verified: false })).toBe(401);
    expect(await check({ email: undefined })).toBe(401);
    expect(await check({ sub: undefined })).toBe(401);
  });
  it("assigns actors from rules only: first match, else unknown", async () => {
    const auth = api({ issuers: [humanIssuer()] });
    const actor = async (extra: Record<string, unknown>) =>
      principalOf(await auth(request(bearer(await mint(rsa, claims(extra))))))
        .actor;
    expect(await actor({ groups: ["agents", "platform"] })).toBe("ai");
    expect(await actor({ groups: ["platform"] })).toBe("human");
    const noActors = api({ issuers: [humanIssuer({ actors: [] })] });
    expect(
      principalOf(
        await noActors(
          request(bearer(await mint(rsa, claims({ actor: "human" })))),
        ),
      ).actor,
    ).toBe("unknown");
  });
  it("refuses proxy assertions, the presets' headers and the configured one", async () => {
    const auth = api({
      issuers: [humanIssuer()],
      proxyAuth: {
        preset: "generic",
        header: "x-assert",
        audience: "a",
        jwks: { keys: [ec.publicJwk] },
        canonicalId: { type: "email" },
        grants: [
          { claim: "sub", value: "u", stacks: ["net"], scopes: ["stack:read"] },
        ],
      },
    });
    const token = await mint(rsa, claims());
    expect(status(await auth(request(bearer(token))))).toBe(200);
    for (const header of [
      "x-goog-iap-jwt-assertion",
      "cf-access-jwt-assertion",
      "x-amzn-oidc-data",
      "x-amzn-ava-user-context",
      "x-pomerium-jwt-assertion",
      "x-assert",
    ])
      expect(
        await auth(request({ ...bearer(token), [header]: "x.y.z" })),
      ).toEqual({
        ok: false,
        status: 401,
        detail: "Proxy assertions are not accepted here",
      });
  });
  it("applies notBefore and the clock skew of the issuer", async () => {
    const strict = api({
      issuers: [humanIssuer({ clockSkewSec: 0, notBefore: NOW - 10 })],
    });
    const check = async (extra: Record<string, unknown>) =>
      status(await strict(request(bearer(await mint(rsa, claims(extra))))));
    expect(await check({})).toBe(200);
    expect(await check({ iat: NOW - 20 })).toBe(401);
    expect(await check({ iat: undefined })).toBe(401);
    expect(await check({ exp: NOW - 1 })).toBe(401);
    const lenient = api({ issuers: [humanIssuer()] });
    expect(
      status(
        await lenient(
          request(bearer(await mint(rsa, claims({ exp: NOW - 30 })))),
        ),
      ),
    ).toBe(200);
  });
  it("fails closed when the IdP is down", async () => {
    const jwksUri = `${ISS}/jwks`;
    const up = fakeFetch({
      [`${ISS}/.well-known/openid-configuration`]: () => ({
        body: JSON.stringify({ issuer: ISS, jwks_uri: jwksUri }),
      }),
      [jwksUri]: () => ({ body: JSON.stringify({ keys: [rsa.publicJwk] }) }),
    });
    const raw = { issuers: [humanIssuer({ jwks: undefined })] };
    const token = await mint(rsa, claims());
    expect(status(await api(raw, up.fetch)(request(bearer(token))))).toBe(200);
    expect(
      status(await api(raw, fakeFetch({}).fetch)(request(bearer(token)))),
    ).toBe(401);
  });
});

describe("issuer presets", () => {
  const discovery = (iss: string, jwksUri: string, key: TestKey) =>
    fakeFetch({
      [`${iss}/.well-known/openid-configuration`]: () => ({
        body: JSON.stringify({ issuer: iss, jwks_uri: jwksUri }),
      }),
      [jwksUri]: () => ({ body: JSON.stringify({ keys: [key.publicJwk] }) }),
    });
  it("github-actions: discovery keys, repository_id grants and IDs, workload actor", async () => {
    const f = discovery(
      GITHUB_ACTIONS_ISSUER,
      `${GITHUB_ACTIONS_ISSUER}/.well-known/jwks`,
      rsa,
    );
    const auth = api(
      {
        issuers: [
          {
            preset: "github-actions",
            audience: "https://seifert.example.test",
            grants: [
              {
                claim: "repository_id",
                value: "123456789",
                stacks: ["net"],
                scopes: ["plan:create"],
              },
            ],
          },
        ],
      },
      f.fetch,
    );
    const gha = (extra: Record<string, unknown> = {}) =>
      mint(rsa, {
        iss: GITHUB_ACTIONS_ISSUER,
        aud: "https://seifert.example.test",
        sub: "repo:acme/infra:ref:refs/heads/main",
        repository: "acme/infra",
        repository_id: "123456789",
        ref: "refs/heads/main",
        sha: "0123456789abcdef0123456789abcdef01234567",
        iat: NOW - 5,
        exp: NOW + 300,
        ...extra,
      });
    const principal = principalOf(await auth(request(bearer(await gha()))));
    expect(principal).toMatchObject({
      kind: "oidc",
      issuer: GITHUB_ACTIONS_ISSUER,
      subject: "repo:acme/infra:ref:refs/heads/main",
      canonicalId: "gha:repo/123456789",
      actor: "workload",
    });
    expect(f.calls[0]).toBe(
      `${GITHUB_ACTIONS_ISSUER}/.well-known/openid-configuration`,
    );
    // Grants match the immutable ID; a renamed repository with the old name gets nothing.
    expect(
      status(await auth(request(bearer(await gha({ repository_id: "999" }))))),
    ).toBe(403);
    // Without the claim the canonical ID rule fails: not authenticated at all.
    expect(
      status(
        await auth(request(bearer(await gha({ repository_id: undefined })))),
      ),
    ).toBe(401);
    expect(
      status(
        await auth(
          request(bearer(await gha({ aud: "https://github.com/acme" }))),
        ),
      ),
    ).toBe(401);
  });
  it("gitlab: the configured issuer only, project_id IDs", async () => {
    const GL = "https://gitlab.example.test";
    const f = discovery(GL, `${GL}/oauth/discovery/keys`, rsa2);
    const auth = api(
      {
        issuers: [
          {
            preset: "gitlab",
            issuer: GL,
            audience: "seifert",
            grants: [
              {
                claim: "project_id",
                value: "42",
                stacks: ["net"],
                scopes: ["plan:create"],
              },
            ],
          },
        ],
      },
      f.fetch,
    );
    const gl = (iss: string) =>
      mint(rsa2, {
        iss,
        aud: "seifert",
        sub: "project_path:acme/infra:ref_type:branch:ref:main",
        project_id: "42",
        iat: NOW - 5,
        exp: NOW + 300,
      });
    expect(
      principalOf(await auth(request(bearer(await gl(GL))))),
    ).toMatchObject({
      canonicalId: "gitlab:project/42",
      actor: "workload",
    });
    expect(
      status(await auth(request(bearer(await gl("https://gitlab.com"))))),
    ).toBe(401);
  });
  describe("seifert", () => {
    const seifertSettings = () => ({
      issuers: [
        {
          preset: "seifert",
          jwks: seifertKeys.publicJwks,
          actors: [
            { claim: "sub", value: "aws:role/deployer", actor: "workload" },
          ],
          grants: [
            {
              claim: "sub",
              value: "aws:role/deployer",
              stacks: ["net"],
              scopes: ["plan:create"],
            },
          ],
        },
      ],
    });
    const token = (extra: Record<string, unknown> = {}) =>
      signJwt(seifertKeys.privateJwk, {
        iss: "seifert:acme",
        aud: "seifert",
        sub: "aws:role/deployer",
        iat: NOW - 5,
        exp: NOW + 600,
        jti: "0123456789abcdef",
        ...extra,
      });
    it("verifies the deployment's own tokens with the signer's keys, sub as the canonical ID", async () => {
      const auth = api(seifertSettings());
      expect(
        principalOf(await auth(request(bearer(await token())))),
      ).toMatchObject({
        kind: "seifert",
        issuer: "seifert:acme",
        subject: "aws:role/deployer",
        canonicalId: "aws:role/deployer",
        actor: "workload",
      });
    });
    it("refuses a token outside the claim set, too long-lived, or signed by another key", async () => {
      const auth = api(seifertSettings());
      for (const t of [
        await token({ scope: "stack:admin" }),
        await token({ jti: undefined }),
        await token({ sub: "deployer" }),
        await token({ exp: NOW + 7200 }),
        await token({ iss: "seifert:other" }),
        await signJwt((await generateSeifertKeyPair()).privateJwk, {
          iss: "seifert:acme",
          aud: "seifert",
          sub: "aws:role/deployer",
          iat: NOW - 5,
          exp: NOW + 600,
          jti: "0123456789abcdef",
        }),
      ])
        expect(status(await auth(request(bearer(t))))).toBe(401);
    });
  });
});

describe("dashboard entry point: proxy assertions", () => {
  const grants = [
    {
      claim: "email",
      value: "alice@example.test",
      stacks: ["*all"],
      scopes: ["stack:read"],
    },
  ];
  it("needs proxyAuth", () => {
    expect(() =>
      createAuthenticator({
        entry: "dashboard",
        settings: { issuers: [] },
        now: () => NOW,
      }),
    ).toThrow(/needs proxyAuth/);
  });
  it("Google IAP: ES256, the documented issuer and key URL, email IDs", async () => {
    const aud = "/projects/123/global/backendServices/456";
    const f = fakeFetch({
      "https://www.gstatic.com/iap/verify/public_key-jwk": () => ({
        body: JSON.stringify({ keys: [ec.publicJwk] }),
      }),
    });
    const auth = dashboard(
      { preset: "google-iap", audience: aud, grants },
      f.fetch,
    );
    const iap = {
      iss: "https://cloud.google.com/iap",
      aud,
      sub: "accounts.google.com:1",
      email: "alice@example.test",
      iat: NOW - 5,
      exp: NOW + 300,
    };
    const at = async (c: Record<string, unknown>, key = ec) =>
      auth(request({ "x-goog-iap-jwt-assertion": await mint(key, c) }));
    expect(principalOf(await at(iap))).toMatchObject({
      kind: "proxy",
      issuer: "proxy:google-iap",
      subject: "accounts.google.com:1",
      canonicalId: "email:alice@example.test",
      actor: "unknown",
    });
    expect(f.calls).toEqual([
      "https://www.gstatic.com/iap/verify/public_key-jwk",
    ]);
    for (const bad of [
      { ...iap, aud: "/projects/1/global/backendServices/9" },
      { ...iap, iss: "https://accounts.google.com" },
      { ...iap, exp: NOW - 500 },
      { ...iap, iat: NOW - 1000, exp: NOW + 300 },
    ])
      expect(status(await at(bad))).toBe(401);
    // RS256 is not an IAP algorithm.
    expect(status(await at(iap, rsa))).toBe(401);
  });
  it("Cloudflare Access: RS256 certs under the team domain", async () => {
    const iss = "https://acme.cloudflareaccess.com";
    const f = fakeFetch({
      [`${iss}/cdn-cgi/access/certs`]: () => ({
        body: JSON.stringify({ keys: [rsa.publicJwk], public_certs: [] }),
      }),
    });
    const auth = dashboard(
      { preset: "cloudflare-access", team: "acme", audience: "tag", grants },
      f.fetch,
    );
    const cf = {
      iss,
      aud: ["tag"],
      email: "alice@example.test",
      iat: NOW,
      exp: NOW + 300,
    };
    const at = async (c: Record<string, unknown>) =>
      status(
        await auth(request({ "cf-access-jwt-assertion": await mint(rsa, c) })),
      );
    expect(await at(cf)).toBe(200);
    expect(await at({ ...cf, aud: ["other"] })).toBe(401);
    expect(await at({ ...cf, iss: "https://evil.cloudflareaccess.com" })).toBe(
      401,
    );
  });
  describe("AWS ALB", () => {
    const signer =
      "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/app/web/0123456789abcdef";
    const keyUrl = "https://public-keys.auth.elb.eu-west-1.amazonaws.com/ec-1";
    const alb = {
      sub: "s1",
      email: "alice@example.test",
      email_verified: true,
      exp: NOW + 60,
      iss: "https://idp.example.test",
    };
    const setup = async () => {
      const pem = await pemOf(ec);
      const f = fakeFetch({ [keyUrl]: () => ({ body: pem }) });
      const auth = dashboard(
        { preset: "aws-alb", signer, grants, canonicalId: { type: "email" } },
        f.fetch,
      );
      return { auth, f };
    };
    it("verifies a padded standard-base64 ES256 token against the PEM fetched by kid", async () => {
      const { auth, f } = await setup();
      const token = await mint(ec, alb, {
        albEncoding: true,
        header: { signer },
      });
      expect(token).toMatch(/=/);
      expect(status(await auth(request({ "x-amzn-oidc-data": token })))).toBe(
        200,
      );
      expect(status(await auth(request({ "x-amzn-oidc-data": token })))).toBe(
        200,
      );
      expect(f.calls).toEqual([keyUrl]);
    });
    it("rejects a wrong signer, an expired token and a bad signature", async () => {
      const { auth } = await setup();
      for (const t of [
        await mint(ec, alb, {
          albEncoding: true,
          header: { signer: signer.replace("web", "other") },
        }),
        await mint(ec, alb, { albEncoding: true }),
        await mint(
          ec,
          { ...alb, exp: NOW - 600 },
          { albEncoding: true, header: { signer } },
        ),
        await mint(ec, alb, {
          albEncoding: true,
          header: { signer },
          tamper: true,
        }),
      ])
        expect(status(await auth(request({ "x-amzn-oidc-data": t })))).toBe(
          401,
        );
    });
  });
  describe("AWS Verified Access", () => {
    const signer =
      "arn:aws:ec2:eu-west-1:123456789012:verified-access-instance/vai-0123456789abcdef0";
    const keyUrl =
      "https://public-keys.prod.verified-access.eu-west-1.amazonaws.com/ec384-1";
    const ava = {
      sub: "u-1",
      email: "alice@example.test",
      email_verified: true,
      exp: NOW + 60,
    };
    const setup = async (extra: Record<string, unknown> = {}, url = keyUrl) => {
      const pem = await pemOf(ec384);
      const f = fakeFetch({ [url]: () => ({ body: pem }) });
      const auth = dashboard(
        {
          preset: "aws-verified-access",
          signer,
          grants,
          canonicalId: { type: "email" },
          actors: [
            { claim: "email", value: "alice@example.test", actor: "human" },
          ],
          ...extra,
        },
        f.fetch,
      );
      return { auth, f };
    };
    const header = "x-amzn-ava-user-context";
    it("verifies an ES384 assertion bound to the instance, the key fetched by kid from the region", async () => {
      const { auth, f } = await setup();
      const token = await mint(ec384, ava, {
        albEncoding: true,
        header: { signer },
      });
      expect(
        principalOf(await auth(request({ [header]: token }))),
      ).toMatchObject({
        kind: "proxy",
        issuer: "proxy:aws-verified-access",
        canonicalId: "email:alice@example.test",
        actor: "human",
      });
      expect(f.calls).toEqual([keyUrl]);
    });
    it("fails closed: another instance, no signer, ES256, an expired or forged token, no exp", async () => {
      const { auth } = await setup();
      const { exp: _exp, ...noExp } = ava;
      for (const t of [
        await mint(ec384, ava, {
          header: { signer: signer.replace("vai-0", "vai-1") },
        }),
        await mint(ec384, ava),
        await mint(ec, ava, { header: { signer } }),
        await mint(ec384, { ...ava, exp: NOW - 600 }, { header: { signer } }),
        await mint(ec384, { ...ava, exp: NOW + 3600 }, { header: { signer } }),
        await mint(ec384, ava, { header: { signer }, tamper: true }),
        await mint(ec384, noExp, { header: { signer } }),
      ])
        expect(status(await auth(request({ [header]: t })))).toBe(401);
    });
    it("takes exp from the header when the payload has none", async () => {
      const { auth } = await setup();
      const { exp: _exp, ...noExp } = ava;
      const token = await mint(ec384, noExp, {
        header: { signer, exp: NOW + 60 },
      });
      expect(status(await auth(request({ [header]: token })))).toBe(200);
    });
    it("uses an explicit region or key URL for a signer that is not an instance ARN", async () => {
      const id = "vai-0123456789abcdef0";
      const regional = await setup(
        { signer: id, region: "ap-northeast-1" },
        "https://public-keys.prod.verified-access.ap-northeast-1.amazonaws.com/ec384-1",
      );
      const token = await mint(ec384, ava, { header: { signer: id } });
      expect(status(await regional.auth(request({ [header]: token })))).toBe(
        200,
      );
      const explicit = await setup(
        { signer: id, keyUrl: "https://keys.example.test/{kid}" },
        "https://keys.example.test/ec384-1",
      );
      expect(status(await explicit.auth(request({ [header]: token })))).toBe(
        200,
      );
    });
    it("refuses an audience: Verified Access puts aud inside additional_user_context (S10, AWS docs)", async () => {
      await expect(setup({ audience: "dashboard" })).rejects.toThrow(
        /proxyAuth.audience/,
      );
    });
  });
  it("Pomerium: service-domain audience and issuer, JWKS under /.well-known/pomerium", async () => {
    const host = "seifert.corp.example.test";
    const f = fakeFetch({
      [`https://${host}/.well-known/pomerium/jwks.json`]: () => ({
        body: JSON.stringify({ keys: [ec.publicJwk] }),
      }),
    });
    const auth = dashboard(
      { preset: "pomerium", audience: host, grants },
      f.fetch,
    );
    const p = {
      iss: host,
      aud: host,
      sub: "u",
      email: "alice@example.test",
      iat: NOW,
      exp: NOW + 300,
    };
    const at = async (c: Record<string, unknown>) =>
      status(
        await auth(request({ "x-pomerium-jwt-assertion": await mint(ec, c) })),
      );
    expect(await at(p)).toBe(200);
    expect(await at({ ...p, aud: "x.example.test" })).toBe(401);
  });
  const generic = (extra: Record<string, unknown> = {}) => ({
    preset: "generic",
    header: "x-assert",
    issuer: ISS,
    audience: "seifert",
    jwks: { keys: [ec.publicJwk] },
    canonicalId: { type: "email" },
    grants,
    ...extra,
  });
  it("generic: trusts the asserted email only when told to", async () => {
    const unverified = await mint(
      ec,
      claims({ email: "alice@example.test", email_verified: undefined }),
    );
    expect(
      status(await dashboard(generic())(request({ "x-assert": unverified }))),
    ).toBe(401);
    expect(
      status(
        await dashboard(generic({ assumeEmailVerified: true }))(
          request({ "x-assert": unverified }),
        ),
      ),
    ).toBe(200);
  });
  it("refuses Bearer tokens, alone or beside a valid assertion; a failed assertion is final", async () => {
    const auth = dashboard(generic());
    const good = await mint(ec, claims({ email: "alice@example.test" }));
    const forged = await mint(ec, claims({ email: "alice@example.test" }), {
      tamper: true,
    });
    const jwt = await mint(rsa, claims());
    expect(status(await auth(request({ "x-assert": good })))).toBe(200);
    expect(await auth(request(bearer(jwt)))).toEqual({
      ok: false,
      status: 401,
      detail: "Bearer tokens are not accepted here",
    });
    expect(await auth(request({ ...bearer(jwt), "x-assert": good }))).toEqual({
      ok: false,
      status: 401,
      detail: "Bearer tokens are not accepted here",
    });
    expect(await auth(request({ ...bearer(jwt), "x-assert": forged }))).toEqual(
      {
        ok: false,
        status: 401,
        detail: "Invalid token",
      },
    );
    expect(await auth(request())).toEqual({
      ok: false,
      status: 401,
      detail: "Authentication required",
    });
    // An unconfigured header is never read.
    expect(
      status(await auth(request({ "x-goog-iap-jwt-assertion": good }))),
    ).toBe(401);
  });
  it("ignores the assertion of a request the platform says bypassed the proxy", async () => {
    const auth = dashboard(generic());
    const good = await mint(ec, claims({ email: "alice@example.test" }));
    expect(
      status(await auth(request({ "x-assert": good }), { proxyTrusted: true })),
    ).toBe(200);
    expect(
      await auth(request({ "x-assert": good }), { proxyTrusted: false }),
    ).toEqual({
      ok: false,
      status: 401,
      detail: "Authentication required",
    });
  });
});

describe("canonical IDs across channels", () => {
  it("are equal for one person signing in through the CLI's IdP and through the IAP", async () => {
    const aud = "/projects/1/global/backendServices/2";
    const cli = api({ issuers: [humanIssuer()] });
    const iap = dashboard({
      preset: "google-iap",
      audience: aud,
      jwks: { keys: [ec.publicJwk] },
      grants: [
        {
          claim: "email",
          value: "alice@example.test",
          stacks: ["net"],
          scopes: ["plan:approve"],
        },
      ],
    });
    const viaCli = principalOf(
      await cli(request(bearer(await mint(rsa, claims())))),
    );
    const viaIap = principalOf(
      await iap(
        request({
          "x-goog-iap-jwt-assertion": await mint(ec, {
            iss: "https://cloud.google.com/iap",
            aud,
            sub: "accounts.google.com:777",
            email: "alice@example.test",
            iat: NOW,
            exp: NOW + 300,
          }),
        }),
      ),
    );
    expect(viaCli.subject).not.toBe(viaIap.subject);
    expect(viaCli.canonicalId).toBe("email:alice@example.test");
    expect(viaIap.canonicalId).toBe(viaCli.canonicalId);
  });
});

describe("CSRF", () => {
  const write = (
    headers: Record<string, string>,
    body: string | null = "{}",
    method = "POST",
  ) =>
    new Request("https://seifert.example.test/api/plans/p/approve", {
      method,
      headers,
      body,
    });
  it("requires X-Seifert-Csrf: 1 and a JSON content type for writes", () => {
    expect(CSRF_HEADER).toBe("x-seifert-csrf");
    expect(csrfAllowed(write({}))).toBe(false);
    expect(
      csrfAllowed(
        write({ "X-Seifert-Csrf": "1", "content-type": "text/plain" }),
      ),
    ).toBe(false);
    expect(
      csrfAllowed(
        write({ "X-Seifert-Csrf": "0", "content-type": "application/json" }),
      ),
    ).toBe(false);
    expect(
      csrfAllowed(
        write({ "X-Seifert-Csrf": "1", "content-type": "application/json" }),
      ),
    ).toBe(true);
    expect(
      csrfAllowed(
        write(
          {
            "x-seifert-csrf": "1",
            "content-type": "application/merge-patch+json",
          },
          "{}",
          "PATCH",
        ),
      ),
    ).toBe(true);
    expect(csrfAllowed(write({ "x-seifert-csrf": "1" }, null, "DELETE"))).toBe(
      true,
    );
    expect(csrfAllowed(write({}, null, "DELETE"))).toBe(false);
  });
  it("lets reads through and applies to proxy principals only", () => {
    expect(
      csrfAllowed(new Request("https://seifert.example.test/api/stacks")),
    ).toBe(true);
    expect(csrfRequired({ kind: "proxy" })).toBe(true);
    expect(csrfRequired({ kind: "oidc" })).toBe(false);
    expect(csrfRequired({ kind: "seifert" })).toBe(false);
  });
});

describe("recentAuthIssue (S10)", () => {
  const rule = { maxAgeSec: 600, source: "claims" as const };
  it("takes auth_time, else iat, and fails closed without either", async () => {
    const { recentAuthIssue } = await import("./auth.js");
    expect(
      recentAuthIssue({ claims: { auth_time: 1000 } }, rule, 1500),
    ).toBeUndefined();
    expect(
      recentAuthIssue({ claims: { auth_time: 100, iat: 1499 } }, rule, 1500),
    ).toMatch(/within the last 10 minutes/);
    expect(
      recentAuthIssue({ claims: { iat: 1400 } }, rule, 1500),
    ).toBeUndefined();
    expect(recentAuthIssue({ claims: {} }, rule, 1500)).toMatch(
      /no sign-in time/,
    );
    expect(
      recentAuthIssue({ claims: { auth_time: 9999 } }, rule, 1500),
    ).toMatch(/future/);
    expect(
      recentAuthIssue(
        { claims: {} },
        { maxAgeSec: 600, source: "proxy-session" },
        1500,
      ),
    ).toBeUndefined();
    expect(
      recentAuthIssue(
        { claims: { auth_time: 1000, x: { t: 1490 } } },
        { ...rule, claims: [["x", "t"]] },
        1500,
      ),
    ).toBeUndefined();
  });
});
