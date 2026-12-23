import {
  base64ToBytes,
  bytesToBase64,
  canonicalContext,
  checkEncryptionContext,
  checkMacInput,
  checkPlaintext,
  type EncryptionContext,
  type FingerprintKey,
  type Vault,
  VaultError,
} from "@moriyoshi/seifert-core";

const PREFIX = "v1.";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const encoder = new TextEncoder();

/**
 * The standalone vault: AES-256-GCM with the canonical encryption context as additional data, and
 * HMAC-SHA-256 for the fingerprint key. Both keys are derived with HKDF-SHA-256 from one master
 * secret (distinct `info` strings) and imported non-extractable, so the process holds them only as
 * WebCrypto handles. The ciphertext is `v1.` and base64 of the 12-byte random IV followed by the
 * GCM output.
 */
export class LocalVault implements Vault {
  readonly fingerprintKey: FingerprintKey;

  private constructor(
    private readonly aes: CryptoKey,
    hmac: CryptoKey,
  ) {
    this.fingerprintKey = {
      async mac(digest) {
        checkMacInput(digest);
        return new Uint8Array(
          await crypto.subtle.sign("HMAC", hmac, digest as BufferSource),
        );
      },
    };
  }

  static async fromMaster(master: Uint8Array): Promise<LocalVault> {
    if (master.byteLength < 32)
      throw new Error("vault-local needs a master key of at least 32 bytes");
    const base = await crypto.subtle.importKey(
      "raw",
      master as BufferSource,
      "HKDF",
      false,
      ["deriveKey"],
    );
    const derive = (
      info: string,
      algorithm: AesKeyGenParams | HmacImportParams,
      usages: KeyUsage[],
    ) =>
      crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: encoder.encode("seifert-vault-local"),
          info: encoder.encode(info),
        },
        base,
        algorithm,
        false,
        usages,
      );
    return new LocalVault(
      await derive(
        "seifert-vault-v1 encrypt",
        { name: "AES-GCM", length: 256 },
        ["encrypt", "decrypt"],
      ),
      await derive(
        "seifert-vault-v1 fingerprint",
        { name: "HMAC", hash: "SHA-256", length: 256 },
        ["sign"],
      ),
    );
  }

  async encrypt(
    plaintext: Uint8Array,
    context: EncryptionContext,
  ): Promise<string> {
    checkEncryptionContext(context);
    checkPlaintext(plaintext);
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv,
          additionalData: canonicalContext(context) as BufferSource,
        },
        this.aes,
        plaintext as BufferSource,
      ),
    );
    const out = new Uint8Array(IV_BYTES + sealed.byteLength);
    out.set(iv);
    out.set(sealed, IV_BYTES);
    return `${PREFIX}${bytesToBase64(out)}`;
  }

  async decrypt(
    ciphertext: string,
    context: EncryptionContext,
  ): Promise<Uint8Array> {
    checkEncryptionContext(context);
    let raw: Uint8Array;
    try {
      if (typeof ciphertext !== "string" || !ciphertext.startsWith(PREFIX))
        throw new Error();
      raw = base64ToBytes(ciphertext.slice(PREFIX.length));
    } catch {
      throw new VaultError("invalid", "not a vault-local ciphertext");
    }
    if (raw.byteLength < IV_BYTES + TAG_BYTES)
      throw new VaultError("invalid", "not a vault-local ciphertext");
    try {
      return new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: raw.slice(0, IV_BYTES),
            additionalData: canonicalContext(context) as BufferSource,
          },
          this.aes,
          raw.slice(IV_BYTES) as BufferSource,
        ),
      );
    } catch {
      throw new VaultError(
        "denied",
        "the ciphertext does not open under this context and key",
      );
    }
  }
}
