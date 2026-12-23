import { gzipSync } from "node:zlib";

/** A tar builder for tests, able to write the malformed and malicious archives the extractor refuses. */

export interface TarEntry {
  name: string;
  /** `0` file (default), `5` dir, `2` symlink, `1` hardlink, `3`/`4` devices, `6` FIFO, `x`, `g`, `L`, `K`. */
  type?: string;
  body?: Uint8Array | string;
  linkname?: string;
  mode?: number;
  prefix?: string;
  /** Override the size field (for lying headers). */
  size?: number;
  magic?: "ustar" | "gnu" | "none";
  badChecksum?: boolean;
}

function put(header: Buffer, offset: number, length: number, value: string) {
  header.write(value.slice(0, length), offset, length, "utf8");
}

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

export function tarHeader(entry: TarEntry, size: number): Buffer {
  const header = Buffer.alloc(512);
  put(header, 0, 100, entry.name);
  put(header, 100, 8, octal(entry.mode ?? 0o644, 8));
  put(header, 108, 8, octal(0, 8));
  put(header, 116, 8, octal(0, 8));
  put(header, 124, 12, octal(entry.size ?? size, 12));
  put(header, 136, 12, octal(0, 12));
  header.write(entry.type ?? "0", 156, 1, "latin1");
  if (entry.linkname) put(header, 157, 100, entry.linkname);
  const magic = entry.magic ?? "ustar";
  if (magic === "ustar") {
    header.write("ustar\0", 257, 6, "latin1");
    header.write("00", 263, 2, "latin1");
  } else if (magic === "gnu") header.write("ustar  \0", 257, 8, "latin1");
  if (entry.prefix) put(header, 345, 155, entry.prefix);
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  if (entry.badChecksum) sum += 1;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  return header;
}

/** A pax record: `<len> key=value\n`, where the length counts itself. */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length)
    length = String(length).length + Buffer.byteLength(body);
  return `${length}${body}`;
}

export function tar(
  entries: TarEntry[],
  trailer: Uint8Array = Buffer.alloc(1024),
): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const body =
      typeof entry.body === "string"
        ? Buffer.from(entry.body)
        : Buffer.from(entry.body ?? new Uint8Array());
    parts.push(tarHeader(entry, body.length), body);
    const pad = (512 - (body.length % 512)) % 512;
    parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.from(trailer));
  return Buffer.concat(parts);
}

export const tarGz = (entries: TarEntry[], trailer?: Uint8Array) =>
  gzipSync(tar(entries, trailer));

/** One chunk as a stream, like a fetch body. */
export function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

/** GitHub's layout: a pax global header with the commit, then everything under one top directory. */
export function githubTarball(
  files: Record<string, string>,
  top = "org-infra-0123456",
): Buffer {
  return tarGz([
    {
      name: "pax_global_header",
      type: "g",
      body: paxRecord("comment", "0".repeat(40)),
    },
    { name: `${top}/`, type: "5", mode: 0o755 },
    ...Object.entries(files).map(([name, body]) => ({
      name: `${top}/${name}`,
      body,
    })),
  ]);
}
