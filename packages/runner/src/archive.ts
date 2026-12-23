import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, symlink } from "node:fs/promises";
import { join, posix } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { type TreeEntry, treeDigest } from "@moriyoshi/seifert-core";

/**
 * Safe extraction of a source archive (ARCHITECTURE.md, "Sources"): a gzip-compressed tar (ustar,
 * with pax extended headers and GNU long names) read by a small, strict reader over `node:zlib`,
 * with no tar library. Everything that could write outside the destination, or make a later write
 * do so, is refused and fails the whole extraction:
 *
 * - absolute paths, `..` segments, empty segments, backslashes, control characters, invalid UTF-8,
 *   and paths longer than `maxPathLength` or deeper than `maxDepth`, whether they come from the
 *   ustar header, the ustar prefix, a pax `path`/`linkpath` record or a GNU long name;
 * - device files, FIFOs, sparse and other unknown entry types;
 * - a path that appears twice, or that is both a directory and something else, or that lies under
 *   a file or a symlink (symlinks are created last, after every file, so no write ever follows one);
 * - symlinks whose target is absolute, or that resolve (following the archive's own symlinks, the
 *   way the kernel would) outside the extracted scope; hardlinks to anything but a regular file
 *   extracted before them (they become copies);
 * - more than `maxEntries` entries, a file over `maxFileBytes`, more than `maxTotalBytes` of file
 *   data, a decompressed stream over its bound (a gzip bomb), checksum mismatches, truncated data,
 *   and non-zero bytes after the end-of-archive marker.
 *
 * With `stripTopLevel`, every entry must sit under one top-level directory, which is dropped
 * (GitHub's `<owner>-<repo>-<sha>/`). Entries outside `scope` are read (and counted) but not
 * written. The result's `digest` is `treeDigest` over the written files and symlinks.
 */

export interface ExtractLimits {
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxPathLength: number;
  maxDepth: number;
}

export const DEFAULT_EXTRACT_LIMITS: ExtractLimits = {
  maxEntries: 50_000,
  maxFileBytes: 256 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxPathLength: 4096,
  maxDepth: 64,
};

export interface ExtractOptions {
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
  /** An empty directory the runner created. */
  destination: string;
  stripTopLevel: boolean;
  /** `.` or a relative directory (`isSourceRelativePath`); only entries under it are written. */
  scope: string;
  limits?: Partial<ExtractLimits>;
}

export interface ExtractResult {
  digest: string;
  files: number;
  bytes: number;
}

export class ArchiveError extends Error {
  override name = "ArchiveError";
  constructor(
    message: string,
    readonly entry?: string,
  ) {
    super(
      entry === undefined ? message : `${JSON.stringify(entry)}: ${message}`,
    );
  }
}

const BLOCK = 512;
const decoder = new TextDecoder("utf-8", { fatal: true });

/** Exactly-n reads over an async byte stream, with a bound on everything read. */
class ByteReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private done = false;
  private total = 0;
  private readonly iterator: AsyncIterator<Buffer>;

  constructor(
    source: AsyncIterable<Buffer>,
    private readonly maxBytes: number,
  ) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async fill(n: number): Promise<boolean> {
    while (this.buffered < n && !this.done) {
      const next = await this.iterator.next();
      if (next.done) {
        this.done = true;
        break;
      }
      const chunk = next.value;
      this.total += chunk.length;
      if (this.total > this.maxBytes)
        throw new ArchiveError(
          `the decompressed archive exceeds ${this.maxBytes} bytes`,
        );
      this.chunks.push(chunk);
      this.buffered += chunk.length;
    }
    return this.buffered >= n;
  }

  /** Up to `n` bytes (fewer only at the end). */
  private async takeUpTo(n: number): Promise<Buffer> {
    await this.fill(Math.min(n, 1));
    if (!this.chunks.length) return Buffer.alloc(0);
    const head = this.chunks[0] as Buffer;
    if (head.length <= n) {
      this.chunks.shift();
      this.buffered -= head.length;
      return head;
    }
    this.chunks[0] = head.subarray(n);
    this.buffered -= n;
    return head.subarray(0, n);
  }

  /** Exactly `n` bytes, or `null` at a clean end (nothing left). */
  async block(n: number): Promise<Buffer | null> {
    if (!(await this.fill(n))) {
      if (this.buffered === 0) return null;
      throw new ArchiveError("the archive is truncated");
    }
    const parts: Buffer[] = [];
    let left = n;
    while (left > 0) {
      const part = await this.takeUpTo(left);
      parts.push(part);
      left -= part.length;
    }
    return parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts);
  }

  /** Stream exactly `n` bytes to `sink`. */
  async each(n: number, sink: (chunk: Buffer) => Promise<void> | void) {
    let left = n;
    while (left > 0) {
      const part = await this.takeUpTo(left);
      if (!part.length) throw new ArchiveError("the archive is truncated");
      await sink(part);
      left -= part.length;
    }
  }

  async rest(sink: (chunk: Buffer) => void): Promise<void> {
    for (;;) {
      const part = await this.takeUpTo(64 * 1024);
      if (!part.length) return;
      sink(part);
    }
  }
}

const field = (header: Buffer, start: number, length: number): Buffer => {
  const slice = header.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return nul === -1 ? slice : slice.subarray(0, nul);
};

function text(bytes: Buffer, what: string): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new ArchiveError(`${what} is not valid UTF-8`);
  }
}

/** An octal numeric field. Base-256 (GNU large values) is refused. */
function octal(header: Buffer, start: number, length: number, what: string) {
  const raw = header.subarray(start, start + length);
  if ((raw[0] as number) & 0x80)
    throw new ArchiveError(`${what} uses a base-256 number`);
  const value = raw
    .toString("latin1")
    .replace(/[\0 ]+$/, "")
    .replace(/^ +/, "");
  if (value === "") return 0;
  if (!/^[0-7]{1,12}$/.test(value))
    throw new ArchiveError(`${what} is not an octal number`);
  return Number.parseInt(value, 8);
}

function checksumOk(header: Buffer): boolean {
  const recorded = octal(header, 148, 8, "the header checksum");
  let sum = 0;
  for (let i = 0; i < BLOCK; i++)
    sum += i >= 148 && i < 156 ? 0x20 : (header[i] as number);
  return sum === recorded;
}

/**
 * Parse pax records (`<len> <key>=<value>\n`), strictly. Values stay bytes: vendor records (xattrs,
 * for example) may hold binary data; only the records the reader uses are decoded, as UTF-8.
 */
const PAX_TEXT = new Set(["path", "linkpath", "size"]);
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  const seen = new Set<string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const digits = space === -1 ? "" : data.toString("latin1", offset, space);
    if (!/^[1-9][0-9]{0,8}$/.test(digits))
      throw new ArchiveError("a pax header record has a malformed length");
    const end = offset + Number(digits);
    if (end > data.length || end <= space + 1 || data[end - 1] !== 0x0a)
      throw new ArchiveError("a pax header record is truncated");
    const record = data.subarray(space + 1, end - 1);
    const equals = record.indexOf(0x3d);
    if (equals <= 0) throw new ArchiveError("a pax header record has no key");
    const key = text(record.subarray(0, equals), "a pax header key");
    if (seen.has(key)) throw new ArchiveError(`a pax header repeats ${key}`);
    seen.add(key);
    if (PAX_TEXT.has(key))
      records.set(key, text(record.subarray(equals + 1), `the pax ${key}`));
    offset = end;
  }
  return records;
}

/** Normalize an archive path to `/`-separated segments; refuse anything that could escape. */
function archivePath(raw: string, limits: ExtractLimits): string[] {
  if (raw.length > limits.maxPathLength)
    throw new ArchiveError("the path is too long", raw.slice(0, 64));
  if (raw.startsWith("/")) throw new ArchiveError("the path is absolute", raw);
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f)
      throw new ArchiveError("the path holds a control character", raw);
  }
  if (raw.includes("\\"))
    throw new ArchiveError("the path holds a backslash", raw);
  const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const segments: string[] = [];
  for (const segment of trimmed.split("/")) {
    if (segment === ".") continue;
    if (segment === "..") throw new ArchiveError("the path holds ..", raw);
    if (segment === "")
      throw new ArchiveError("the path has an empty segment", raw);
    segments.push(segment);
  }
  if (segments.length > limits.maxDepth)
    throw new ArchiveError("the path is too deep", raw);
  return segments;
}

type Kind = "file" | "directory" | "symlink";

interface Pending {
  path: string;
  target: string;
}

export async function extractArchive(
  options: ExtractOptions,
): Promise<ExtractResult> {
  const limits = { ...DEFAULT_EXTRACT_LIMITS, ...options.limits };
  const scope = options.scope === "." ? "" : options.scope;
  const inScope = (path: string) =>
    scope === "" || path === scope || path.startsWith(`${scope}/`);
  const body: AsyncIterable<Uint8Array> =
    options.body instanceof ReadableStream
      ? Readable.fromWeb(
          options.body as import("node:stream/web").ReadableStream<Uint8Array>,
        )
      : options.body;
  const gunzip = createGunzip();
  const compressed = Readable.from(body);
  // `pipe` does not forward errors: a failing body (an oversize download) must fail the read.
  compressed.on("error", (error) => gunzip.destroy(error));
  compressed.pipe(gunzip);
  // Headers and padding add at most 3 blocks per entry (pax or long name, header, padding).
  const reader = new ByteReader(
    gunzip,
    limits.maxTotalBytes + (limits.maxEntries + 4) * 4 * BLOCK + 10 * 1024,
  );
  const kinds = new Map<string, Kind>();
  const fileHashes = new Map<string, { sha256: string; executable: boolean }>();
  const symlinks: Pending[] = [];
  let top: string | undefined;
  let entries = 0;
  let total = 0;
  let files = 0;
  let pax: Map<string, string> | undefined;
  let longName: string | undefined;
  let longLink: string | undefined;

  /** Claim a path for a kind; implied parents become directories, and nothing may conflict. */
  const claim = (path: string, kind: Kind) => {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join("/");
      const existing = kinds.get(parent);
      if (existing === undefined) kinds.set(parent, "directory");
      else if (existing !== "directory")
        throw new ArchiveError(`lies under a ${existing}`, path);
    }
    const existing = kinds.get(path);
    if (
      existing !== undefined &&
      !(existing === "directory" && kind === "directory")
    )
      throw new ArchiveError("appears twice in the archive", path);
    kinds.set(path, kind);
  };

  try {
    for (;;) {
      const header = await reader.block(BLOCK);
      if (header === null)
        throw new ArchiveError("the archive has no end marker");
      if (header.every((byte) => byte === 0)) {
        // The end marker; GNU tar pads with more zero blocks. Anything else is hidden content.
        await reader.rest((chunk) => {
          if (!chunk.every((byte) => byte === 0))
            throw new ArchiveError("data follows the end of the archive");
        });
        break;
      }
      if (!checksumOk(header))
        throw new ArchiveError("a header checksum is wrong");
      const magic = header.toString("latin1", 257, 263);
      const ustar = magic === "ustar\0";
      const gnu = magic === "ustar ";
      if (!ustar && !gnu) throw new ArchiveError("an entry is not ustar");
      const type = String.fromCharCode(header[156] as number);
      let size = octal(header, 124, 12, "an entry size");
      const padded = Math.ceil(size / BLOCK) * BLOCK;

      // Metadata entries: they describe the next entry.
      if (type === "x" || type === "g" || type === "L" || type === "K") {
        if (size > 1024 * 1024)
          throw new ArchiveError("a metadata entry is too large");
        const data = (await reader.block(padded)) ?? Buffer.alloc(0);
        const content = data.subarray(0, size);
        if (type === "g") {
          // GitHub's pax_global_header carries `comment=<sha>`; a global path or size is refused.
          for (const key of paxRecords(content).keys())
            if (key === "path" || key === "linkpath" || key === "size")
              throw new ArchiveError(`a global pax header sets ${key}`);
          continue;
        }
        if (type === "x") {
          if (pax) throw new ArchiveError("two pax headers precede one entry");
          pax = paxRecords(content);
        } else {
          const name = text(
            field(content, 0, content.length),
            "a GNU long name",
          );
          if (type === "L") {
            if (longName !== undefined)
              throw new ArchiveError("two GNU long names precede one entry");
            longName = name;
          } else {
            if (longLink !== undefined)
              throw new ArchiveError(
                "two GNU long link names precede one entry",
              );
            longLink = name;
          }
        }
        continue;
      }

      entries++;
      if (entries > limits.maxEntries)
        throw new ArchiveError(
          `the archive has more than ${limits.maxEntries} entries`,
        );
      let rawName = text(field(header, 0, 100), "an entry name");
      const prefix = ustar
        ? text(field(header, 345, 155), "an entry prefix")
        : "";
      if (prefix) rawName = `${prefix}/${rawName}`;
      let rawLink = text(field(header, 157, 100), "a link name");
      if (longName !== undefined) rawName = longName;
      if (longLink !== undefined) rawLink = longLink;
      if (pax?.has("path")) rawName = pax.get("path") as string;
      if (pax?.has("linkpath")) rawLink = pax.get("linkpath") as string;
      if (pax?.has("size")) {
        const value = pax.get("size") as string;
        if (!/^[0-9]{1,15}$/.test(value))
          throw new ArchiveError("a pax size is malformed", rawName);
        size = Number(value);
      }
      pax = undefined;
      longName = undefined;
      longLink = undefined;
      const dataBlocks = Math.ceil(size / BLOCK) * BLOCK;
      const mode = octal(header, 100, 8, "an entry mode");

      let segments = archivePath(rawName, limits);
      if (options.stripTopLevel) {
        const first = segments[0];
        if (first === undefined)
          throw new ArchiveError("an entry names the archive's top", rawName);
        if (top === undefined) top = first;
        else if (first !== top)
          throw new ArchiveError(
            "lies outside the archive's top-level directory",
            rawName,
          );
        segments = segments.slice(1);
      }
      const path = segments.join("/");
      if (path === "") {
        if (type !== "5")
          throw new ArchiveError("only a directory may name the top", rawName);
        await reader.each(dataBlocks, () => {});
        continue;
      }
      const wanted = inScope(path);
      const target = join(options.destination, ...segments);

      switch (type) {
        case "0":
        case "\0":
        case "7": {
          if (size > limits.maxFileBytes)
            throw new ArchiveError(
              `is larger than ${limits.maxFileBytes} bytes`,
              path,
            );
          total += size;
          if (total > limits.maxTotalBytes)
            throw new ArchiveError(
              `the files exceed ${limits.maxTotalBytes} bytes`,
            );
          claim(path, "file");
          if (!wanted) {
            await reader.each(dataBlocks, () => {});
            break;
          }
          await mkdir(join(options.destination, ...segments.slice(0, -1)), {
            recursive: true,
            mode: 0o755,
          });
          const executable = (mode & 0o111) !== 0;
          const handle = await open(
            target,
            constants.O_WRONLY |
              constants.O_CREAT |
              constants.O_EXCL |
              constants.O_NOFOLLOW,
            executable ? 0o755 : 0o644,
          );
          const hash = createHash("sha256");
          try {
            let left = size;
            await reader.each(dataBlocks, async (chunk) => {
              const data =
                left >= chunk.length ? chunk : chunk.subarray(0, left);
              left -= data.length;
              if (data.length) {
                hash.update(data);
                await handle.write(data);
              }
            });
          } finally {
            await handle.close();
          }
          fileHashes.set(path, { sha256: hash.digest("hex"), executable });
          files++;
          break;
        }
        case "5":
          if (size !== 0) await reader.each(dataBlocks, () => {});
          claim(path, "directory");
          if (wanted) await mkdir(target, { recursive: true, mode: 0o755 });
          break;
        case "2": {
          if (size !== 0)
            throw new ArchiveError("a symlink carries data", path);
          if (!rawLink) throw new ArchiveError("a symlink has no target", path);
          if (rawLink.startsWith("/"))
            throw new ArchiveError("a symlink is absolute", path);
          if (
            rawLink.length > limits.maxPathLength ||
            rawLink.includes("\0") ||
            rawLink.includes("\\")
          )
            throw new ArchiveError("a symlink target is malformed", path);
          claim(path, "symlink");
          if (wanted) symlinks.push({ path, target: rawLink });
          break;
        }
        case "1": {
          if (size !== 0)
            throw new ArchiveError("a hardlink carries data", path);
          let linked = archivePath(rawLink, limits);
          if (options.stripTopLevel) {
            if (linked[0] !== top)
              throw new ArchiveError("a hardlink leaves the archive", path);
            linked = linked.slice(1);
          }
          const source = linked.join("/");
          const original = fileHashes.get(source);
          if (!original || kinds.get(source) !== "file")
            throw new ArchiveError(
              "a hardlink must name a regular file extracted before it",
              path,
            );
          claim(path, "file");
          if (!wanted) break;
          await mkdir(join(options.destination, ...segments.slice(0, -1)), {
            recursive: true,
            mode: 0o755,
          });
          // A copy, never a real link: a link would tie two paths to one inode.
          const from = await open(
            join(options.destination, ...linked),
            constants.O_RDONLY | constants.O_NOFOLLOW,
          );
          const to = await open(
            target,
            constants.O_WRONLY |
              constants.O_CREAT |
              constants.O_EXCL |
              constants.O_NOFOLLOW,
            original.executable ? 0o755 : 0o644,
          );
          try {
            await to.writeFile(await from.readFile());
          } finally {
            await from.close();
            await to.close();
          }
          fileHashes.set(path, original);
          files++;
          break;
        }
        case "3":
        case "4":
        case "6":
          throw new ArchiveError("device files and FIFOs are refused", path);
        default:
          throw new ArchiveError(
            `entry type ${JSON.stringify(type)} is refused`,
            path,
          );
      }
    }
  } finally {
    gunzip.destroy();
    compressed.destroy();
  }

  // Symlinks last: resolve each through the archive's own tree, as the kernel would, and refuse
  // any that leaves the scope.
  const resolveInside = (start: string, linkTarget: string): boolean => {
    let hops = 0;
    const walk = (base: string[], rest: string[]): string[] | null => {
      const stack = [...base];
      const queue = [...rest];
      while (queue.length) {
        const segment = queue.shift() as string;
        if (segment === "" || segment === ".") continue;
        if (segment === "..") {
          if (!stack.length) return null;
          stack.pop();
          continue;
        }
        stack.push(segment);
        const here = stack.join("/");
        const link = symlinkTargets.get(here);
        if (link !== undefined) {
          if (++hops > 40) return null;
          stack.pop();
          queue.unshift(...link.split("/"));
        }
      }
      return stack;
    };
    const resolved = walk(
      posix.dirname(start) === "." ? [] : posix.dirname(start).split("/"),
      linkTarget.split("/"),
    );
    if (resolved === null) return false;
    return inScope(resolved.join("/"));
  };
  const symlinkTargets = new Map(symlinks.map((s) => [s.path, s.target]));
  for (const link of symlinks) {
    if (!resolveInside(link.path, link.target))
      throw new ArchiveError(
        "a symlink resolves outside the source",
        link.path,
      );
  }
  for (const link of symlinks) {
    const segments = link.path.split("/");
    await mkdir(join(options.destination, ...segments.slice(0, -1)), {
      recursive: true,
      mode: 0o755,
    });
    await symlink(link.target, join(options.destination, ...segments));
  }

  const tree: TreeEntry[] = [];
  for (const [path, file] of fileHashes)
    if (inScope(path)) tree.push({ path, type: "file", ...file });
  for (const link of symlinks)
    tree.push({ path: link.path, type: "symlink", target: link.target });
  return { digest: await treeDigest(tree), files, bytes: total };
}
