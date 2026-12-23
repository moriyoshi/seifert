import { RECORD_ID } from "./store.js";

/**
 * The `Blob` port (ARCHITECTURE.md, "Ports"): plan files, plan JSON, results and redacted logs.
 * The TypeScript name is `BlobStore`, because `Blob` is the Web-standard global.
 *
 * - **Keys.** Two prefixes only, one directory per plan or job: `plans/<planId>/<name>` (what a
 *   plan job writes and its apply reads: `plan.bin`, `plan.json`) and `jobs/<jobId>/<name>`
 *   (results and redacted logs). The runner's IAM session is confined to its own two directories
 *   by the `seifert:plan` and `seifert:job` session tags, so the layout is part of the contract:
 *   build keys with {@link planBlobKey} and {@link jobBlobKey}; anything else is `invalid`.
 * - **Writes** take bytes or a stream, are bounded by the adapter's `maxObjectBytes` and record
 *   the SHA-256 of what was written (S3 checks it on upload). A key may be written again; the S3
 *   bucket is versioned and old versions expire per prefix.
 * - **Reads** return a stream bounded by the caller's `maxBytes` (and the adapter's limit): a
 *   declared size over it is refused before any byte is read, and a body that runs past it errors
 *   the stream with `too-large`. A missing key is `null`, not an error.
 */
export interface BlobStore {
  put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    options: BlobPutOptions,
  ): Promise<BlobWritten>;
  get(key: string, options: BlobGetOptions): Promise<BlobObject | null>;
  head(key: string): Promise<BlobInfo | null>;
}

export interface BlobPutOptions {
  contentType: string;
}
export interface BlobGetOptions {
  /** The largest body the caller accepts. */
  maxBytes: number;
  /** A specific version (S3 `versionId`); the current one otherwise. */
  version?: string;
}
export interface BlobInfo {
  key: string;
  size: number;
  contentType: string;
  /** Hex SHA-256 of the body, recorded at write time. */
  sha256: string;
  /** The backend's version of this write (S3 `versionId`), when it keeps versions. */
  version?: string;
}
export type BlobWritten = BlobInfo;
export interface BlobObject extends BlobInfo {
  body: ReadableStream<Uint8Array>;
}

export type BlobErrorCode =
  | "invalid"
  | "denied"
  | "too-large"
  | "corrupt"
  | "unavailable";

export class BlobError extends Error {
  override name = "BlobError";
  constructor(
    readonly code: BlobErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const BLOB_PREFIXES = ["plans", "jobs"] as const;
export type BlobPrefix = (typeof BLOB_PREFIXES)[number];
/** An object's name inside its plan or job directory. */
export const BLOB_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTENT_TYPE =
  /^[a-z]+\/[A-Za-z0-9.+-]{1,100}(?:; ?charset=[A-Za-z0-9-]{1,40})?$/;

function directoryKey(prefix: BlobPrefix, id: string, name: string): string {
  if (!RECORD_ID.test(id))
    throw new BlobError(
      "invalid",
      `${prefix} id ${JSON.stringify(id)} is not a record id`,
    );
  if (!BLOB_NAME.test(name))
    throw new BlobError(
      "invalid",
      `blob name ${JSON.stringify(name)} is not allowed`,
    );
  return `${prefix}/${id}/${name}`;
}
export const planBlobKey = (planId: string, name: string): string =>
  directoryKey("plans", planId, name);
export const jobBlobKey = (jobId: string, name: string): string =>
  directoryKey("jobs", jobId, name);

export interface ParsedBlobKey {
  prefix: BlobPrefix;
  id: string;
  name: string;
}
/** Parse a key; `invalid` unless it is exactly `<plans|jobs>/<id>/<name>`. */
export function parseBlobKey(key: string): ParsedBlobKey {
  const parts = typeof key === "string" ? key.split("/") : [];
  const [prefix, id, name] = parts;
  if (
    parts.length !== 3 ||
    !(BLOB_PREFIXES as readonly string[]).includes(prefix ?? "") ||
    !RECORD_ID.test(id ?? "") ||
    !BLOB_NAME.test(name ?? "")
  )
    throw new BlobError(
      "invalid",
      `blob key ${JSON.stringify(key)} is not plans/<planId>/<name> or jobs/<jobId>/<name>`,
    );
  return {
    prefix: prefix as BlobPrefix,
    id: id as string,
    name: name as string,
  };
}

export function checkContentType(contentType: string): string {
  if (typeof contentType !== "string" || !CONTENT_TYPE.test(contentType))
    throw new BlobError(
      "invalid",
      `content type ${JSON.stringify(contentType)} is not allowed`,
    );
  return contentType;
}

export function checkMaxBytes(maxBytes: number): number {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new BlobError("invalid", "maxBytes must be a non-negative integer");
  return maxBytes;
}

/**
 * Read bytes or a whole stream into memory, refusing more than `maxBytes` (adapters buffer a write
 * to hash it and to send one request with a known length).
 */
export async function readBounded(
  body: Uint8Array | ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  if (body instanceof Uint8Array) {
    if (body.byteLength > maxBytes)
      throw new BlobError(
        "too-large",
        `the body is ${body.byteLength} bytes, over the limit of ${maxBytes}`,
      );
    return body;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BlobError(
          "too-large",
          `the body is over the limit of ${maxBytes} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Pass a body through while counting it; error with `too-large` past `maxBytes`. `declared` is the
 * backend's stated size: a larger one is refused before reading, and a body that ends short of it
 * is `corrupt`.
 */
export function boundedBlobBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  declared?: number,
): ReadableStream<Uint8Array> {
  if (declared !== undefined && declared > maxBytes)
    throw new BlobError(
      "too-large",
      `the object is ${declared} bytes, over the limit of ${maxBytes}`,
    );
  const reader = body.getReader();
  let count = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const item = await reader.read();
        if (item.done) {
          if (declared !== undefined && count !== declared)
            controller.error(
              new BlobError(
                "corrupt",
                `the object ended after ${count} of ${declared} bytes`,
              ),
            );
          else controller.close();
          return;
        }
        count += item.value.byteLength;
        if (count > maxBytes) {
          await reader.cancel().catch(() => {});
          controller.error(
            new BlobError(
              "too-large",
              `the object is over the limit of ${maxBytes} bytes`,
            ),
          );
          return;
        }
        controller.enqueue(item.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as BufferSource),
  );
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}
