import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  base64ToBytes,
  bytesToBase64,
  checkEncryptionContext,
  checkMacInput,
  checkPlaintext,
  type EncryptionContext,
  type FingerprintKey,
  type Logger,
  type Vault,
  VaultError,
} from "@moriyoshi/seifert-core";

export interface KmsVaultOptions {
  region: string;
  /** A KMS endpoint origin (`https://kms.<region>.amazonaws.com` by default). */
  endpoint: string;
  /** The symmetric `ENCRYPT_DECRYPT` key (ARN), for encrypt and decrypt. */
  keyId?: string;
  /** The `HMAC_256` key (ARN) of the fingerprint key; only the runner holds it. */
  macKeyId?: string;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  requestTimeoutMs?: number;
  overallTimeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Logger;
}

const DENIED = new Set([
  "InvalidCiphertextException",
  "IncorrectKeyException",
  "AccessDeniedException",
  "InvalidKeyUsageException",
  "DisabledException",
  "KMSInvalidStateException",
  "NotFoundException",
]);

const isArn = (value: string) => value.startsWith("arn:");

/**
 * The deployment's vault over AWS KMS (ARCHITECTURE.md, "Ports" and "Approver-supplied
 * credentials"): `Encrypt` and `Decrypt` with the encryption context (KMS binds it to the
 * ciphertext and checks it on decrypt, and the key policy conditions the runner's decrypt on
 * `kms:EncryptionContext:jobId`), and `GenerateMac` with `HMAC_SHA_256` for the fingerprint key.
 * JSON 1.1 protocol over `fetch` with SigV4; there is no AWS SDK. `Decrypt` names the key, so a
 * ciphertext of another key is refused rather than opened with it.
 */
export class KmsVault implements Vault {
  readonly fingerprintKey: FingerprintKey;

  constructor(private readonly options: KmsVaultOptions) {
    this.fingerprintKey = {
      mac: async (digest) => {
        checkMacInput(digest);
        const macKeyId = this.options.macKeyId;
        if (!macKeyId)
          throw new VaultError(
            "denied",
            "this role holds no fingerprint key (vault-kms macKeyId)",
          );
        const result = await this.call("GenerateMac", {
          KeyId: macKeyId,
          Message: bytesToBase64(digest),
          MacAlgorithm: "HMAC_SHA_256",
        });
        if (
          typeof result.Mac !== "string" ||
          result.MacAlgorithm !== "HMAC_SHA_256" ||
          (isArn(macKeyId) && result.KeyId !== macKeyId)
        )
          throw new VaultError("unavailable", "KMS answered GenerateMac oddly");
        const mac = base64ToBytes(result.Mac);
        if (mac.byteLength !== 32)
          throw new VaultError(
            "unavailable",
            "KMS returned a MAC of the wrong size",
          );
        return mac;
      },
    };
  }

  private requireKey(): string {
    if (!this.options.keyId)
      throw new VaultError(
        "denied",
        "this role holds no vault key (vault-kms keyId)",
      );
    return this.options.keyId;
  }

  private async call(
    action: "Encrypt" | "Decrypt" | "GenerateMac",
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await awsRequest({
        service: "kms",
        region: this.options.region,
        url: `${this.options.endpoint}/`,
        method: "POST",
        body: JSON.stringify(body),
        protocol: "json",
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": `TrentService.${action}`,
        },
        credentials: this.options.credentials,
        fetch: this.options.fetch,
        sleep: this.options.sleep,
        random: this.options.random,
        requestTimeoutMs: this.options.requestTimeoutMs,
        overallTimeoutMs: this.options.overallTimeoutMs,
      });
    } catch (error) {
      if (!(error instanceof AwsRequestError)) throw error;
      this.options.logger?.warn("KMS vault request failed", {
        action,
        code: error.code,
      });
      if (error.code && DENIED.has(error.code))
        throw new VaultError("denied", `KMS refused ${action} (${error.code})`);
      if (error.code === "ValidationException")
        throw new VaultError("invalid", `KMS refused ${action} as malformed`);
      throw new VaultError(
        error.code === "CredentialsUnavailable" ? "denied" : "unavailable",
        `KMS could not be asked to ${action} (${error.code ?? error.status ?? "error"})`,
      );
    }
    return (await response.json()) as Record<string, unknown>;
  }

  async encrypt(
    plaintext: Uint8Array,
    context: EncryptionContext,
  ): Promise<string> {
    checkEncryptionContext(context);
    checkPlaintext(plaintext);
    const keyId = this.requireKey();
    const result = await this.call("Encrypt", {
      KeyId: keyId,
      Plaintext: bytesToBase64(plaintext),
      EncryptionContext: { ...context },
      EncryptionAlgorithm: "SYMMETRIC_DEFAULT",
    });
    if (
      typeof result.CiphertextBlob !== "string" ||
      !result.CiphertextBlob ||
      (isArn(keyId) && result.KeyId !== keyId)
    )
      throw new VaultError("unavailable", "KMS answered Encrypt oddly");
    return result.CiphertextBlob;
  }

  async decrypt(
    ciphertext: string,
    context: EncryptionContext,
  ): Promise<Uint8Array> {
    checkEncryptionContext(context);
    if (
      typeof ciphertext !== "string" ||
      !ciphertext ||
      ciphertext.length > 8192 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext)
    )
      throw new VaultError("invalid", "not a KMS ciphertext");
    const keyId = this.requireKey();
    const result = await this.call("Decrypt", {
      KeyId: keyId,
      CiphertextBlob: ciphertext,
      EncryptionContext: { ...context },
      EncryptionAlgorithm: "SYMMETRIC_DEFAULT",
    });
    if (
      typeof result.Plaintext !== "string" ||
      (isArn(keyId) && result.KeyId !== keyId)
    )
      throw new VaultError("unavailable", "KMS answered Decrypt oddly");
    return base64ToBytes(result.Plaintext);
  }
}
