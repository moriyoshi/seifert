import { deflateRawSync } from "node:zlib";

/**
 * A minimal, deterministic ZIP writer for Lambda bundles: deflated entries, a fixed timestamp
 * (1980-01-01) and mode 0644, so the same bundle always gives the same archive and the same
 * `source_code_hash`. No ZIP64: a Lambda ZIP is at most 50 MB.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes)
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01

export function zip(
  entries: readonly { name: string; data: Uint8Array }[],
): Uint8Array {
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of [...entries].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    if (
      !/^[A-Za-z0-9._/-]+$/.test(entry.name) ||
      entry.name
        .split("/")
        .some((part) => part === "" || part === "." || part === "..")
    )
      throw new Error(`refusing ZIP entry name ${entry.name}`);
    const name = new TextEncoder().encode(entry.name);
    const compressed = deflateRawSync(entry.data, { level: 9 });
    const crc = crc32(entry.data);
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(6, 0, true);
    header.setUint16(8, 8, true);
    header.setUint16(10, DOS_TIME, true);
    header.setUint16(12, DOS_DATE, true);
    header.setUint32(14, crc, true);
    header.setUint32(18, compressed.byteLength, true);
    header.setUint32(22, entry.data.byteLength, true);
    header.setUint16(26, name.byteLength, true);
    header.setUint16(28, 0, true);
    const record = new DataView(new ArrayBuffer(46));
    record.setUint32(0, 0x02014b50, true);
    record.setUint16(4, (3 << 8) | 20, true); // made by Unix
    record.setUint16(6, 20, true);
    record.setUint16(8, 0, true);
    record.setUint16(10, 8, true);
    record.setUint16(12, DOS_TIME, true);
    record.setUint16(14, DOS_DATE, true);
    record.setUint32(16, crc, true);
    record.setUint32(20, compressed.byteLength, true);
    record.setUint32(24, entry.data.byteLength, true);
    record.setUint16(28, name.byteLength, true);
    record.setUint32(38, (0o100644 << 16) >>> 0, true);
    record.setUint32(42, offset, true);
    local.push(new Uint8Array(header.buffer), name, compressed);
    central.push(new Uint8Array(record.buffer), name);
    offset += 30 + name.byteLength + compressed.byteLength;
  }
  const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const parts = [...local, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(
    parts.reduce((sum, part) => sum + part.byteLength, 0),
  );
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
