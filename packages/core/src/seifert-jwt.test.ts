import { describe, expect, it } from "vitest";
import {
  SEIFERT_MAX_LIFETIME_SEC,
  seifertIssuer,
  seifertTokenClaimsSchema,
} from "./seifert-jwt.js";

describe("Seifert token claim set", () => {
  const claims = (
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    iss: seifertIssuer("acme"),
    sub: "aws:role/deployer",
    aud: "seifert",
    iat: 1000,
    exp: 1600,
    jti: "0123456789abcdef",
    ...extra,
  });
  const ok = (value: Record<string, unknown>) =>
    seifertTokenClaimsSchema.safeParse(value).success;
  it("accepts exactly the minted claims", () => {
    expect(seifertIssuer("acme")).toBe("seifert:acme");
    expect(ok(claims())).toBe(true);
    expect(ok(claims({ nbf: 1000 }))).toBe(true);
    expect(SEIFERT_MAX_LIFETIME_SEC).toBe(86400);
  });
  it("refuses extra, missing or malformed claims", () => {
    expect(ok(claims({ scope: "stack:admin" }))).toBe(false);
    expect(ok(claims({ actor: "human" }))).toBe(false);
    for (const key of ["iss", "sub", "aud", "iat", "exp", "jti"]) {
      const { [key]: _gone, ...rest } = claims();
      expect(ok(rest)).toBe(false);
    }
    expect(ok(claims({ iss: "https://seifert.example.test" }))).toBe(false);
    expect(ok(claims({ sub: "deployer" }))).toBe(false);
    expect(ok(claims({ aud: ["seifert"] }))).toBe(false);
    expect(ok(claims({ jti: "short" }))).toBe(false);
    expect(ok(claims({ exp: 1000 }))).toBe(false);
    expect(ok(claims({ iat: 1.5 }))).toBe(false);
  });
});
