import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  base64ToBytes,
  base64Url,
  bytesToBase64,
  derToJoseSignature,
  publicJwkFromSpki,
  type VerdictKey,
  type VerdictSigner,
  verifyEs256Signature,
} from "@moriyoshi/seifert-core";

/**
 * The reviewer's verdict-signing key. On AWS a KMS asymmetric key (`ECC_NIST_P256`, ES256): the
 * private half never leaves KMS and the function role may only `kms:Sign` (and read the public
 * key). Locally a private JWK (EC P-256 or Ed25519) from the environment or a file.
 */
export interface VerdictKeyPair {
  signer: VerdictSigner;
  publicKey: VerdictKey;
}

/** RFC 7638 thumbprint (as the signer adapters and the KMS module compute `kid`). */
async function thumbprint(jwk: Record<string, string>): Promise<string> {
  const members =
    jwk.kty === "EC"
      ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }
      : { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(members)),
  );
  return base64Url(new Uint8Array(digest));
}

/** A verdict key from a private JWK (`kty` EC P-256 or OKP Ed25519, with `d`). */
export async function jwkVerdictKey(text: string): Promise<VerdictKeyPair> {
  let jwk: Record<string, string>;
  try {
    jwk = JSON.parse(text) as Record<string, string>;
  } catch {
    throw new Error("the verdict key is not a JWK (JSON)");
  }
  const ec = jwk.kty === "EC" && jwk.crv === "P-256";
  const ed = jwk.kty === "OKP" && jwk.crv === "Ed25519";
  if ((!ec && !ed) || typeof jwk.d !== "string" || typeof jwk.x !== "string")
    throw new Error(
      "the verdict key must be a private EC P-256 or OKP Ed25519 JWK",
    );
  const algorithm = ec
    ? { name: "ECDSA", namedCurve: "P-256" }
    : { name: "Ed25519" };
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    jwk as JsonWebKey,
    algorithm,
    false,
    ["sign"],
  );
  const kid = jwk.kid ?? (await thumbprint(jwk));
  const alg = ec ? ("ES256" as const) : ("EdDSA" as const);
  return {
    signer: {
      alg,
      kid,
      sign: async (input) =>
        new Uint8Array(
          await crypto.subtle.sign(
            ec ? { name: "ECDSA", hash: "SHA-256" } : { name: "Ed25519" },
            privateKey,
            input as BufferSource,
          ),
        ),
    },
    publicKey: ec
      ? {
          kty: "EC",
          crv: "P-256",
          x: jwk.x,
          y: jwk.y as string,
          alg: "ES256",
          kid,
          use: "sig",
        }
      : { kty: "OKP", crv: "Ed25519", x: jwk.x, alg: "EdDSA", kid, use: "sig" },
  };
}

/** A fresh Ed25519 key pair as private JWK text (local development and the local evaluation). */
export async function generateVerdictJwk(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  return JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
}

export interface AwsAccess {
  region: string;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  /** An endpoint origin for every AWS call (an emulator). */
  endpoint?: string;
  fetch?: typeof fetch;
}

const endpointOf = (aws: AwsAccess, service: string) =>
  (aws.endpoint ?? `https://${service}.${aws.region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );

async function jsonCall(
  aws: AwsAccess,
  service: "kms" | "secretsmanager",
  target: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await awsRequest({
    service,
    region: aws.region,
    url: `${endpointOf(aws, service)}/`,
    method: "POST",
    body: JSON.stringify(body),
    protocol: "json",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": target,
    },
    credentials: aws.credentials,
    ...(aws.fetch ? { fetch: aws.fetch } : {}),
  });
  return (await response.json()) as Record<string, unknown>;
}

/**
 * A KMS verdict key. `Sign` with `MessageType: DIGEST` over the SHA-256 of the signing input (a
 * verdict may exceed KMS's 4096-byte RAW limit), the DER signature converted to JOSE `r || s` and
 * checked against the key's public half before use.
 */
export async function kmsVerdictKey(
  keyId: string,
  aws: AwsAccess,
): Promise<VerdictKeyPair> {
  const described = await jsonCall(aws, "kms", "TrentService.GetPublicKey", {
    KeyId: keyId,
  });
  if (
    described.KeySpec !== "ECC_NIST_P256" ||
    described.KeyUsage !== "SIGN_VERIFY" ||
    typeof described.PublicKey !== "string"
  )
    throw new Error(
      "the verdict key must be a KMS ECC_NIST_P256 SIGN_VERIFY key",
    );
  const publicJwk = await publicJwkFromSpki(base64ToBytes(described.PublicKey));
  return {
    signer: {
      alg: "ES256",
      kid: publicJwk.kid,
      async sign(input) {
        const digest = new Uint8Array(
          await crypto.subtle.digest("SHA-256", input as BufferSource),
        );
        const result = await jsonCall(aws, "kms", "TrentService.Sign", {
          KeyId: keyId,
          Message: bytesToBase64(digest),
          MessageType: "DIGEST",
          SigningAlgorithm: "ECDSA_SHA_256",
        });
        if (typeof result.Signature !== "string")
          throw new AwsRequestError("kms", "InvalidResponse", undefined, false);
        const signature = derToJoseSignature(base64ToBytes(result.Signature));
        if (!(await verifyEs256Signature(publicJwk, input, signature)))
          throw new Error("KMS returned a signature that does not verify");
        return signature;
      },
    },
    publicKey: {
      kty: "EC",
      crv: "P-256",
      x: publicJwk.x,
      y: publicJwk.y,
      alg: "ES256",
      kid: publicJwk.kid,
      use: "sig",
    },
  };
}

/** A Secrets Manager secret's string (the API key, the HMAC key). */
export async function secretString(
  arn: string,
  aws: AwsAccess,
): Promise<string> {
  const result = await jsonCall(
    aws,
    "secretsmanager",
    "secretsmanager.GetSecretValue",
    {
      SecretId: arn,
    },
  );
  if (typeof result.SecretString !== "string" || !result.SecretString)
    throw new Error("the secret has no string value");
  return result.SecretString;
}

/** An HMAC key as Seifert shares it: base64 of at least 32 bytes. */
export function hmacKeyOf(text: string): Uint8Array {
  const key = base64ToBytes(text.trim());
  if (key.length < 32)
    throw new Error("the HMAC key must be at least 32 bytes");
  return key;
}
