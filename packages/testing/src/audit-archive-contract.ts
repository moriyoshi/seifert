import {
  AUDIT_ARCHIVE_KEY,
  type AuditArchive,
  AuditArchiveError,
  auditEventKey,
  decisionKey,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";

/**
 * The `AuditArchive` contract: an object is written once; a second write of its key leaves the
 * first content and answers `exists`; a key outside the exporter's layout is refused before the
 * backend. A fixture reads back what the backend holds.
 */
export interface AuditArchiveFixture {
  archive: AuditArchive;
  read(key: string): Promise<string | undefined>;
  dispose?(): Promise<void>;
}

export function runAuditArchiveContract(
  name: string,
  make: () => AuditArchiveFixture | Promise<AuditArchiveFixture>,
): void {
  const withFixture =
    (body: (f: AuditArchiveFixture) => Promise<void>) => async () => {
      const f = await make();
      try {
        await body(f);
      } finally {
        await f.dispose?.();
      }
    };
  const enc = (text: string) => new TextEncoder().encode(text);
  describe(`AuditArchive contract: ${name}`, () => {
    it(
      "writes an object once and keeps the first content",
      withFixture(async (f) => {
        const key = auditEventKey({ stack: "net", at: 5, id: "e1" });
        expect(key).toBe("audit/net/000000000000005-e1.json");
        expect(await f.archive.putOnce(key, enc('{"a":1}\n'))).toBe("written");
        expect(await f.archive.putOnce(key, enc('{"a":2}\n'))).toBe("exists");
        expect(await f.read(key)).toBe('{"a":1}\n');
        const decision = decisionKey("net", "p1", "d1");
        expect(await f.archive.putOnce(decision, enc("{}\n"))).toBe("written");
      }),
    );
    it(
      "refuses keys outside the export layout",
      withFixture(async (f) => {
        for (const key of [
          "plans/p1/plan.bin",
          "audit/net/../x.json",
          "audit/NET/1-e.json",
        ])
          await expect(f.archive.putOnce(key, enc("x"))).rejects.toBeInstanceOf(
            AuditArchiveError,
          );
      }),
    );
  });
}

/** The reference fake. */
export class MemoryAuditArchive implements AuditArchive {
  readonly objects = new Map<string, string>();
  async putOnce(key: string, body: Uint8Array): Promise<"written" | "exists"> {
    if (!AUDIT_ARCHIVE_KEY.test(key))
      throw new AuditArchiveError(
        "invalid",
        `not an audit archive key: ${key}`,
      );
    if (this.objects.has(key)) return "exists";
    this.objects.set(key, new TextDecoder().decode(body));
    return "written";
  }
}
