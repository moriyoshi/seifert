import type { FingerprintKey } from "./plan-analysis.js";
import { RECORD_ID } from "./store.js";

/**
 * The `Vault` port (ARCHITECTURE.md, "Ports"): short-lived secrets encrypted under an encryption
 * context, and the deployment's fingerprint key.
 *
 * - **Context.** Every secret is bound to an encryption context, a small string map that names
 *   what the secret is for. It always carries `jobId` (the KMS key policy lets the runner decrypt
 *   only when `kms:EncryptionContext:jobId` equals its session's `seifert:job` tag, or, for lent
 *   credentials, `planId` its `seifert:plan` tag: `credentialsContext`) and `purpose`.
 *   Decrypting needs the identical context; key order does not matter.
 * - **Ciphertext.** An opaque string (base64 for `vault-kms`, `v1.` and base64 for `vault-local`),
 *   what the store keeps (`CredentialRecord.ciphertext`). Only the adapter that wrote it can read
 *   it.
 * - **Fingerprint key.** `fingerprintKey.mac` is HMAC-SHA-256 under a key that never leaves the
 *   vault (a KMS `HMAC_256` key and `GenerateMac`; a local key for `vault-local`). Anything that
 *   computes `planFingerprint` takes a `FingerprintKey`, so the vault's is passed as it is.
 * - **Roles.** `api`, `dashboard` and `steps` encrypt; only the `runner` decrypts (scoped by
 *   context) and MACs. Both operations need a `VaultError` on refusal, never a silent fallback.
 */
export interface Vault {
  encrypt(plaintext: Uint8Array, context: EncryptionContext): Promise<string>;
  decrypt(ciphertext: string, context: EncryptionContext): Promise<Uint8Array>;
  readonly fingerprintKey: FingerprintKey;
}

export type EncryptionContext = Readonly<Record<string, string>>;

/**
 * What a secret is for. `source-token` is the GitHub installation token Prepare mints for the
 * runner's fetch (S6); `credentials` an approver's lent credentials (S8).
 */
export const VAULT_PURPOSES = ["source-token", "credentials"] as const;
export type VaultPurpose = (typeof VAULT_PURPOSES)[number];

/** KMS's `Encrypt` limit on plaintext; every adapter enforces the same. */
export const MAX_VAULT_PLAINTEXT_BYTES = 4096;
/** Every context key the IAM policies allow (`kms:EncryptionContextKeys`). */
export const VAULT_CONTEXT_KEYS = [
  "jobId",
  "purpose",
  "planId",
  "slot",
  "principal",
] as const;
const MAX_CONTEXT_VALUE_LENGTH = 256;

export type VaultErrorCode =
  /** A malformed context, plaintext or ciphertext: a caller bug, refused before the backend. */
  | "invalid"
  /** The ciphertext does not open under this context and key (or was tampered with), or access was refused. */
  | "denied"
  | "too-large"
  | "unavailable";

export class VaultError extends Error {
  override name = "VaultError";
  constructor(
    readonly code: VaultErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Refuse a context the port does not allow: unknown keys, no `jobId` or `purpose`, odd values. */
export function checkEncryptionContext(
  context: EncryptionContext,
): EncryptionContext {
  if (typeof context !== "object" || context === null || Array.isArray(context))
    throw new VaultError("invalid", "the encryption context must be a map");
  for (const [key, value] of Object.entries(context)) {
    if (!(VAULT_CONTEXT_KEYS as readonly string[]).includes(key))
      throw new VaultError(
        "invalid",
        `encryption context key ${JSON.stringify(key)} is not one of ${VAULT_CONTEXT_KEYS.join(", ")}`,
      );
    if (
      typeof value !== "string" ||
      !value ||
      value.length > MAX_CONTEXT_VALUE_LENGTH ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
      /[\u0000-\u001f\u007f]/.test(value)
    )
      throw new VaultError(
        "invalid",
        `encryption context value of ${key} must be 1 to ${MAX_CONTEXT_VALUE_LENGTH} printable characters`,
      );
  }
  if (!context.jobId || !RECORD_ID.test(context.jobId))
    throw new VaultError(
      "invalid",
      "the encryption context needs a jobId (the runner's decrypt is scoped by it)",
    );
  if (
    !context.purpose ||
    !(VAULT_PURPOSES as readonly string[]).includes(context.purpose)
  )
    throw new VaultError(
      "invalid",
      `the encryption context needs a purpose (${VAULT_PURPOSES.join(", ")})`,
    );
  return context;
}

/** The context of a job's source token (Prepare encrypts it, the runner decrypts it). */
export function sourceTokenContext(jobId: string): EncryptionContext {
  return checkEncryptionContext({ jobId, purpose: "source-token" });
}

/** A context's canonical bytes (keys sorted, JSON): `vault-local`'s AES-GCM additional data. */
export function canonicalContext(context: EncryptionContext): Uint8Array {
  const sorted = Object.keys(context)
    .sort()
    .map((key) => [key, context[key]]);
  return new TextEncoder().encode(JSON.stringify(sorted));
}

export function checkPlaintext(plaintext: Uint8Array): Uint8Array {
  if (!(plaintext instanceof Uint8Array))
    throw new VaultError("invalid", "the plaintext must be bytes");
  if (plaintext.byteLength === 0)
    throw new VaultError("invalid", "the plaintext is empty");
  if (plaintext.byteLength > MAX_VAULT_PLAINTEXT_BYTES)
    throw new VaultError(
      "too-large",
      `the plaintext is ${plaintext.byteLength} bytes, over the limit of ${MAX_VAULT_PLAINTEXT_BYTES}`,
    );
  return plaintext;
}

/** The fingerprint key's input: `changesFingerprint` passes a SHA-256 digest (32 bytes). */
export function checkMacInput(digest: Uint8Array): Uint8Array {
  if (
    !(digest instanceof Uint8Array) ||
    digest.byteLength === 0 ||
    digest.byteLength > MAX_VAULT_PLAINTEXT_BYTES
  )
    throw new VaultError(
      "invalid",
      `the MAC input must be 1 to ${MAX_VAULT_PLAINTEXT_BYTES} bytes`,
    );
  return digest;
}
