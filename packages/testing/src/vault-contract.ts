import {
  type EncryptionContext,
  MAX_VAULT_PLAINTEXT_BYTES,
  type Plan,
  planFingerprint,
  type Vault,
  VaultError,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";

/**
 * The `Vault` port contract (ARCHITECTURE.md, "Ports"; `core/vault.ts`). A fixture is a vault
 * over a fake backend, plus a second vault of the same kind with other keys (what another
 * deployment would hold).
 */
export interface VaultFixture {
  vault: Vault;
  /** Same adapter, different keys. */
  other: Vault;
  /** Backend requests so far (0 for a vault without one). */
  requests(): number;
  dispose?: () => Promise<void> | void;
}

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);

async function vaultError(promise: Promise<unknown>): Promise<VaultError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VaultError);
    return error as VaultError;
  }
  throw new Error("expected a VaultError");
}

/** Flip one character of the ciphertext's payload, keeping it well-formed base64. */
function tamper(ciphertext: string): string {
  const at = Math.floor(ciphertext.length / 2);
  const c = ciphertext[at] === "A" ? "B" : "A";
  return `${ciphertext.slice(0, at)}${c}${ciphertext.slice(at + 1)}`;
}

const plan = (value: string): Plan =>
  ({
    format_version: "1.2",
    resource_changes: [
      {
        address: "aws_s3_bucket.a",
        mode: "managed",
        type: "aws_s3_bucket",
        name: "a",
        provider_name: "registry.terraform.io/hashicorp/aws",
        change: {
          actions: ["create"],
          before: null,
          after: { bucket: value },
          after_unknown: {},
          before_sensitive: false,
          after_sensitive: { bucket: true },
        },
      },
    ],
  }) as unknown as Plan;

export function runVaultContract(
  name: string,
  makeFixture: () => VaultFixture | Promise<VaultFixture>,
): void {
  const withFixture =
    (body: (fixture: VaultFixture) => Promise<void>) => async () => {
      const fixture = await makeFixture();
      try {
        await body(fixture);
      } finally {
        await fixture.dispose?.();
      }
    };
  const context: EncryptionContext = {
    jobId: "job-1",
    purpose: "source-token",
  };

  describe(`Vault contract: ${name}`, () => {
    it(
      "round-trips a secret under its encryption context, in any key order",
      withFixture(async ({ vault }) => {
        const ciphertext = await vault.encrypt(bytes("ghs_secret"), context);
        expect(typeof ciphertext).toBe("string");
        expect(ciphertext).not.toContain("ghs_secret");
        expect(text(await vault.decrypt(ciphertext, context))).toBe(
          "ghs_secret",
        );
        expect(
          text(
            await vault.decrypt(ciphertext, {
              purpose: "source-token",
              jobId: "job-1",
            }),
          ),
        ).toBe("ghs_secret");
        const again = await vault.encrypt(bytes("ghs_secret"), context);
        expect(again).not.toBe(ciphertext);
      }),
    );

    it(
      "refuses another context, a tampered ciphertext and another key as denied",
      withFixture(async ({ vault, other }) => {
        const ciphertext = await vault.encrypt(bytes("secret"), {
          ...context,
          planId: "plan-1",
        });
        for (const wrong of [
          { ...context, planId: "plan-2" },
          { jobId: "job-2", purpose: "source-token", planId: "plan-1" },
          context,
          { ...context, planId: "plan-1", slot: "prod" },
        ])
          expect(
            (await vaultError(vault.decrypt(ciphertext, wrong))).code,
          ).toBe("denied");
        expect(
          (
            await vaultError(
              vault.decrypt(tamper(ciphertext), {
                ...context,
                planId: "plan-1",
              }),
            )
          ).code,
        ).toMatch(/^(denied|invalid)$/);
        expect(
          (
            await vaultError(
              other.decrypt(ciphertext, { ...context, planId: "plan-1" }),
            )
          ).code,
        ).toMatch(/^(denied|invalid)$/);
      }),
    );

    it(
      "refuses a malformed context or plaintext before asking the backend",
      withFixture(async (f) => {
        const before = f.requests();
        for (const bad of [
          { purpose: "source-token" },
          { jobId: "job-1" },
          { jobId: "job-1", purpose: "other" },
          { jobId: "../x", purpose: "source-token" },
          { jobId: "job-1", purpose: "source-token", extra: "x" },
          { jobId: "job-1", purpose: "source-token", planId: "" },
          { jobId: "job-1", purpose: "source-token", planId: "a\nb" },
        ] as EncryptionContext[]) {
          expect(
            (await vaultError(f.vault.encrypt(bytes("x"), bad))).code,
          ).toBe("invalid");
          expect((await vaultError(f.vault.decrypt("AAAA", bad))).code).toBe(
            "invalid",
          );
        }
        expect(
          (await vaultError(f.vault.encrypt(new Uint8Array(), context))).code,
        ).toBe("invalid");
        expect(
          (
            await vaultError(
              f.vault.encrypt(
                new Uint8Array(MAX_VAULT_PLAINTEXT_BYTES + 1),
                context,
              ),
            )
          ).code,
        ).toBe("too-large");
        expect((await vaultError(f.vault.decrypt("", context))).code).toBe(
          "invalid",
        );
        expect(f.requests()).toBe(before);
        // The largest plaintext is accepted.
        const big = new Uint8Array(MAX_VAULT_PLAINTEXT_BYTES).fill(7);
        expect(
          await f.vault.decrypt(await f.vault.encrypt(big, context), context),
        ).toEqual(big);
      }),
    );

    it(
      "MACs with a key of its own: stable, keyed, and HMAC-SHA-256 sized",
      withFixture(async ({ vault, other }) => {
        const digest = new Uint8Array(32).fill(1);
        const mac = await vault.fingerprintKey.mac(digest);
        expect(mac).toBeInstanceOf(Uint8Array);
        expect(mac.byteLength).toBe(32);
        expect(await vault.fingerprintKey.mac(digest)).toEqual(mac);
        expect(
          await vault.fingerprintKey.mac(new Uint8Array(32).fill(2)),
        ).not.toEqual(mac);
        expect(await other.fingerprintKey.mac(digest)).not.toEqual(mac);
      }),
    );

    it(
      "backs planFingerprint: a change in a sensitive value changes the fingerprint",
      withFixture(async ({ vault }) => {
        const a = await planFingerprint(plan("one"), vault.fingerprintKey);
        expect(a).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
        expect(await planFingerprint(plan("one"), vault.fingerprintKey)).toBe(
          a,
        );
        expect(
          await planFingerprint(plan("two"), vault.fingerprintKey),
        ).not.toBe(a);
      }),
    );
  });
}
