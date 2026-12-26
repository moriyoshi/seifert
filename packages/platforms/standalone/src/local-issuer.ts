import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ActorRule,
  type GrantSetting,
  type IssuerSettingsInput,
  LOCAL_DEV_ISSUER,
} from "@moriyoshi/seifert-core";

/** The local issuer's key in the state directory: an ES256 private JWK only its user can read. */
export const LOCAL_ISSUER_KEY_FILE = "local-issuer.jwk";
/** The audience of the local issuer's tokens unless the deployment names another. */
export const LOCAL_ISSUER_AUDIENCE = "seifert-local";
/** At most a day: `seifert standalone token` mints shorter ones by default. */
export const LOCAL_ISSUER_MAX_LIFETIME_SEC = 86_400;

export interface LocalIssuerKey {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  d: string;
  kid: string;
}

export function localIssuerKeyPath(stateDirectory: string): string {
  return join(stateDirectory, LOCAL_ISSUER_KEY_FILE);
}

function readKey(path: string): LocalIssuerKey {
  const key = JSON.parse(readFileSync(path, "utf8")) as LocalIssuerKey;
  if (key.kty !== "EC" || key.crv !== "P-256" || !key.d || !key.kid)
    throw new Error(`${path} is not the local issuer's ES256 key`);
  return key;
}

/** The local issuer's key, made (once, 0600) when the state directory has none. */
export function localIssuerKey(stateDirectory: string): LocalIssuerKey {
  const path = localIssuerKeyPath(stateDirectory);
  try {
    return readKey(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  const jwk = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  }).privateKey.export({ format: "jwk" });
  const key = {
    kty: "EC",
    crv: "P-256",
    x: jwk.x as string,
    y: jwk.y as string,
    d: jwk.d as string,
    kid: `local-${randomBytes(6).toString("hex")}`,
  } as const;
  try {
    // `wx`: a concurrent start that wrote first wins, and its key is the one read back.
    writeFileSync(path, `${JSON.stringify(key)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return readKey(path);
}

/**
 * The standalone platform's development issuer: trust tokens that `seifert standalone token`
 * mints with the key in `<stateDirectory>/local-issuer.jwk` (made on first use). Its `iss` is
 * {@link LOCAL_DEV_ISSUER}, its canonical IDs `local:<sub>`; a token is a human's when it carries
 * `actor_type: human`, a workload's otherwise. The grants are the deployment's to state. Other
 * platforms refuse it: the key is a file on the developer's machine.
 */
export function localIssuer(options: {
  stateDirectory: string;
  grants: GrantSetting[];
  audience?: string;
  actors?: ActorRule[];
}): IssuerSettingsInput {
  const { d: _private, ...publicKey } = localIssuerKey(options.stateDirectory);
  return {
    issuer: LOCAL_DEV_ISSUER,
    audience: options.audience ?? LOCAL_ISSUER_AUDIENCE,
    algorithms: ["ES256"],
    jwks: { keys: [publicKey] },
    maxLifetimeSec: LOCAL_ISSUER_MAX_LIFETIME_SEC,
    canonicalId: { type: "claim", claim: "sub", prefix: "local:" },
    actors: options.actors ?? [
      { claim: "actor_type", value: "human", actor: "human" },
      { claim: "iss", value: LOCAL_DEV_ISSUER, actor: "workload" },
    ],
    grants: options.grants,
  };
}
