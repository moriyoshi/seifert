// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/http/src/identity-proxy.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// Kept: the signed-assertion presets and their defaults. Removed: unsigned identity headers
// (Seifert accepts signed assertions only). New: the aws-verified-access preset.
import {
  albRegion,
  type ProxyPreset,
  type ProxySettings,
  verifiedAccessRegion,
} from "@moriyoshi/seifert-core";
import type { JwtAlgorithm, VerifyRules } from "./jwt.js";

/**
 * Preset defaults. errtraq checked the first four against the vendor documentation:
 * - Google IAP: https://docs.cloud.google.com/iap/docs/signed-headers-howto
 * - Cloudflare Access: https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/
 * - AWS ALB: https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html
 * - Pomerium: https://www.pomerium.com/docs/capabilities/getting-users-identity
 * AWS Verified Access was designed in S2 without the documentation and checked against it in S10
 * (https://docs.aws.amazon.com/verified-access/latest/ug/user-claims-passing.html): the header,
 * ES384, the key URL, `signer` the instance ARN and `exp` in the JWT header (120 s) match; `iss`
 * is a header field too and `aud` sits inside `additional_user_context`, so neither is checked.
 * Every detail that matters for security is bound by explicit settings and fails closed when
 * the real assertion differs (not yet observed against a real instance).
 */
export interface ResolvedSignedProxy {
  preset: ProxyPreset;
  header: string;
  rules: Omit<VerifyRules, "now">;
  keys:
    | { type: "jwks"; jwks?: unknown; jwksUri?: string; issuer?: string }
    | { type: "pem"; urlTemplate: string };
  assumeEmailVerified: boolean;
}

/** The assertion header of each preset; the API entry point refuses every one of them. */
export const PRESET_ASSERTION_HEADERS: Readonly<
  Record<Exclude<ProxyPreset, "generic">, string>
> = {
  "google-iap": "x-goog-iap-jwt-assertion",
  "cloudflare-access": "cf-access-jwt-assertion",
  "aws-alb": "x-amzn-oidc-data",
  "aws-verified-access": "x-amzn-ava-user-context",
  pomerium: "x-pomerium-jwt-assertion",
  dev: "x-seifert-dev-assertion",
};
/** The issuer and audience of the standalone platform's development proxy (`dev` preset). */
export const DEV_PROXY_ISSUER = "seifert-dev-proxy";
export const DEV_PROXY_AUDIENCE = "seifert-dev-dashboard";

/** Merge a preset's defaults under the explicit settings; every field stays overridable. */
export function resolveSignedProxy(s: ProxySettings): ResolvedSignedProxy {
  const preset = s.preset;
  let header: string | undefined = s.header;
  let issuer = s.issuer;
  let jwksUri = s.jwksUri;
  let algorithms: JwtAlgorithm[] | undefined = s.algorithms;
  let maxLifetimeSec = s.maxLifetimeSec;
  let assume = s.assumeEmailVerified;
  let lenientBase64 = false;
  let headerExpFallback = false;
  let keyUrl = s.keyUrl;
  const pemDefault = !s.jwks && !s.jwksUri;
  switch (preset) {
    case "google-iap":
      header ??= PRESET_ASSERTION_HEADERS[preset];
      issuer ??= "https://cloud.google.com/iap";
      if (!s.jwks)
        jwksUri ??= "https://www.gstatic.com/iap/verify/public_key-jwk";
      algorithms ??= ["ES256"];
      // The documented maximum lifetime is 10 minutes plus twice a 30 s skew.
      maxLifetimeSec ??= 660;
      assume ??= true;
      break;
    case "cloudflare-access":
      header ??= PRESET_ASSERTION_HEADERS[preset];
      issuer ??= `https://${s.team}.cloudflareaccess.com`;
      if (!s.jwks) jwksUri ??= `${issuer}/cdn-cgi/access/certs`;
      algorithms ??= ["RS256"];
      assume ??= true;
      break;
    case "aws-alb": {
      header ??= PRESET_ASSERTION_HEADERS[preset];
      algorithms ??= ["ES256"];
      // The ALB token is short-lived and standard-base64 padded. The AWS documentation lists
      // `exp` only in the JWT header; a real ALB (errtraq ALB-b run 1) carries it in both the
      // header and the payload. The header value is a fallback for a payload without one.
      maxLifetimeSec ??= 600;
      lenientBase64 = true;
      headerExpFallback = true;
      if (!keyUrl && pemDefault) {
        const region = s.signer ? albRegion(s.signer) : undefined;
        if (!region)
          throw new Error(
            "aws-alb: keyUrl is required when the signer ARN is not a commercial-region ALB ARN",
          );
        keyUrl = `https://public-keys.auth.elb.${region}.amazonaws.com/{kid}`;
      }
      break;
    }
    case "aws-verified-access": {
      // Verified Access passes the user context as an ES384 JWT whose header names the signing
      // instance (`signer`) and the key (`kid`); the public key is a PEM at a regional endpoint.
      // Like the ALB token it is short-lived: the same lifetime cap, the same encoding leniency.
      header ??= PRESET_ASSERTION_HEADERS[preset];
      algorithms ??= ["ES384"];
      maxLifetimeSec ??= 600;
      lenientBase64 = true;
      headerExpFallback = true;
      if (!keyUrl && pemDefault) {
        const region =
          s.region ?? (s.signer ? verifiedAccessRegion(s.signer) : undefined);
        if (!region)
          throw new Error(
            "aws-verified-access: region (or keyUrl) is required when the signer is not a Verified Access instance ARN",
          );
        keyUrl = `https://public-keys.prod.verified-access.${region}.amazonaws.com/{kid}`;
      }
      break;
    }
    case "pomerium":
      header ??= PRESET_ASSERTION_HEADERS[preset];
      // The documentation names no algorithm; accept both curve and RSA signatures.
      algorithms ??= ["ES256", "RS256"];
      // The documented `iss` and `aud` both match the service domain.
      issuer ??= s.audience;
      if (!s.jwks)
        jwksUri ??= `https://${s.audience}/.well-known/pomerium/jwks.json`;
      assume ??= true;
      break;
    case "dev":
      // Signed by the standalone platform's development proxy with a key it makes at start; the
      // platform passes the public key as `jwks` (never configured: the aws platform refuses
      // the preset).
      header ??= PRESET_ASSERTION_HEADERS[preset];
      issuer = DEV_PROXY_ISSUER;
      algorithms ??= ["ES256"];
      maxLifetimeSec ??= 300;
      assume ??= true;
      if (!s.jwks)
        throw new Error(
          "proxyAuth: the dev preset needs the development proxy's jwks",
        );
      break;
    case "generic":
      break;
  }
  if (!header) throw new Error("proxyAuth: no assertion header");
  if (!s.signer && (preset === "aws-alb" || preset === "aws-verified-access"))
    throw new Error(`proxyAuth: ${preset} needs a signer`);
  const aws = preset === "aws-alb" || preset === "aws-verified-access";
  const rules: ResolvedSignedProxy["rules"] = {
    algorithms: algorithms ?? ["RS256", "ES256"],
    // AWS assertions carry the IdP's `iss` and no `aud`: only explicit values are checked.
    ...(issuer && (!aws || s.issuer) ? { issuer } : {}),
    ...(preset === "dev"
      ? { audience: DEV_PROXY_AUDIENCE }
      : s.audience && !aws
        ? { audience: s.audience }
        : {}),
    ...(s.signer ? { signer: s.signer } : {}),
    ...(s.tokenUse ? { tokenUse: s.tokenUse } : {}),
    ...(s.typ ? { typ: s.typ } : {}),
    ...(maxLifetimeSec ? { maxLifetimeSec } : {}),
    ...(lenientBase64 ? { lenientBase64 } : {}),
    ...(headerExpFallback ? { headerExpFallback } : {}),
  };
  const keys: ResolvedSignedProxy["keys"] = keyUrl
    ? { type: "pem", urlTemplate: keyUrl }
    : {
        type: "jwks",
        ...(s.jwks ? { jwks: s.jwks } : {}),
        ...(jwksUri ? { jwksUri } : {}),
        ...(issuer ? { issuer } : {}),
      };
  return {
    preset,
    header,
    rules,
    keys,
    assumeEmailVerified: assume === true,
  };
}
