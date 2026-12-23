import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import {
  BlobError,
  type BlobGetOptions,
  type BlobInfo,
  type BlobObject,
  type BlobPutOptions,
  type BlobStore,
  type BlobWritten,
  boundedBlobBody,
  checkContentType,
  checkMaxBytes,
  parseBlobKey,
  readBounded,
  sha256Hex,
} from "@moriyoshi/seifert-core";

export interface FsBlobOptions {
  /** An absolute directory; created (mode 0700) when missing. */
  root: string;
  maxObjectBytes: number;
}

interface Meta {
  size: number;
  contentType: string;
  sha256: string;
}

/**
 * The standalone `BlobStore` on the local filesystem: `<root>/data/<key>` holds the bytes and
 * `<root>/meta/<key>.json` their size, type and SHA-256, so no object name can collide with a
 * metadata file. Writes go to a temporary file in the same directory and are renamed into place,
 * serialized per key in this process. Keys are checked by `parseBlobKey` before any path is built,
 * so no key can leave the root. It keeps no versions.
 */
export class FsBlobStore implements BlobStore {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly options: FsBlobOptions) {
    if (!isAbsolute(options.root))
      throw new Error("blob-fs needs an absolute root");
  }

  private paths(key: string) {
    parseBlobKey(key);
    return {
      data: join(this.options.root, "data", ...key.split("/")),
      meta: `${join(this.options.root, "meta", ...key.split("/"))}.json`,
    };
  }

  private serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.catch(() => {});
    this.locks.set(key, settled);
    void settled.then(() => {
      if (this.locks.get(key) === settled) this.locks.delete(key);
    });
    return next;
  }

  async put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    options: BlobPutOptions,
  ): Promise<BlobWritten> {
    const paths = this.paths(key);
    const contentType = checkContentType(options.contentType);
    const bytes = await readBounded(body, this.options.maxObjectBytes);
    const meta: Meta = {
      size: bytes.byteLength,
      contentType,
      sha256: await sha256Hex(bytes),
    };
    return this.serialize(key, async () => {
      const suffix = `.tmp-${crypto.randomUUID()}`;
      try {
        await mkdir(dirname(paths.data), { recursive: true, mode: 0o700 });
        await mkdir(dirname(paths.meta), { recursive: true, mode: 0o700 });
        await writeFile(`${paths.data}${suffix}`, bytes, {
          mode: 0o600,
          flag: "wx",
        });
        await writeFile(`${paths.meta}${suffix}`, JSON.stringify(meta), {
          mode: 0o600,
          flag: "wx",
        });
        await rename(`${paths.data}${suffix}`, paths.data);
        await rename(`${paths.meta}${suffix}`, paths.meta);
      } catch (error) {
        throw new BlobError(
          "unavailable",
          `blob-fs could not write ${key}: ${(error as Error).message}`,
        );
      }
      return { key, ...meta };
    });
  }

  async head(key: string): Promise<BlobInfo | null> {
    const paths = this.paths(key);
    let text: string;
    try {
      text = await readFile(paths.meta, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new BlobError("unavailable", `blob-fs could not read ${key}`);
    }
    let meta: Meta;
    try {
      meta = JSON.parse(text) as Meta;
    } catch {
      throw new BlobError(
        "corrupt",
        `blob-fs metadata of ${key} is unreadable`,
      );
    }
    return {
      key,
      size: meta.size,
      contentType: meta.contentType,
      sha256: meta.sha256,
    };
  }

  async get(key: string, options: BlobGetOptions): Promise<BlobObject | null> {
    const paths = this.paths(key);
    const maxBytes = Math.min(
      checkMaxBytes(options.maxBytes),
      this.options.maxObjectBytes,
    );
    if (options.version !== undefined)
      throw new BlobError("invalid", "blob-fs keeps no versions");
    const info = await this.head(key);
    if (!info) return null;
    let size: number;
    try {
      size = (await stat(paths.data)).size;
    } catch {
      throw new BlobError(
        "corrupt",
        `blob-fs has metadata but no data for ${key}`,
      );
    }
    if (size !== info.size)
      throw new BlobError(
        "corrupt",
        `blob-fs data of ${key} does not match its metadata`,
      );
    const stream = Readable.toWeb(
      createReadStream(paths.data),
    ) as ReadableStream<Uint8Array>;
    try {
      return { ...info, body: boundedBlobBody(stream, maxBytes, info.size) };
    } catch (error) {
      await stream.cancel().catch(() => {});
      throw error;
    }
  }
}
