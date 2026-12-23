import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  BlobError,
  type BlobGetOptions,
  type BlobInfo,
  type BlobObject,
  type BlobPutOptions,
  type BlobStore,
  type BlobWritten,
  boundedBlobBody,
  bytesToBase64,
  checkContentType,
  checkMaxBytes,
  type Logger,
  parseBlobKey,
  readBounded,
  sha256Hex,
} from "@moriyoshi/seifert-core";

export interface S3BlobOptions {
  bucket: string;
  region: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  maxObjectBytes: number;
  requestTimeoutMs: number;
  transferTimeoutMs: number;
  fetch?: typeof fetch;
  logger?: Logger;
}

const SHA256_META = "x-amz-meta-seifert-sha256";
const HEX64 = /^[0-9a-f]{64}$/;

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (byte) =>
    Number.parseInt(byte, 16),
  );
}

/**
 * The deployment's `BlobStore` on its versioned S3 bucket (`infra/modules/aws/s3`), with SigV4
 * requests over `fetch` and no AWS SDK. A write is one `PutObject` of the whole body (at most
 * `maxObjectBytes`; multipart uploads are not used) with `x-amz-checksum-sha256`, so S3 refuses a
 * body that changed on the way, and the hex digest as object metadata, which `HeadObject` and
 * `GetObject` return. Reads stream the body bounded by the caller's limit; an object without the
 * digest was not written by Seifert and is `corrupt`.
 */
export class S3BlobStore implements BlobStore {
  private readonly endpoint: URL;

  constructor(private readonly options: S3BlobOptions) {
    const url = new URL(
      options.endpoint ??
        `https://s3.${options.region}.${options.region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}`,
    );
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      throw new Error("blob-s3: invalid S3 endpoint");
    this.endpoint = url;
  }

  private url(key: string, query = ""): string {
    // Keys are `<prefix>/<record id>/<name>` of [A-Za-z0-9._-] only: nothing to encode.
    parseBlobKey(key);
    const { bucket } = this.options;
    if (this.options.forcePathStyle)
      return `${this.endpoint.origin}/${bucket}/${key}${query}`;
    return `${this.endpoint.protocol}//${bucket}.${this.endpoint.host}/${key}${query}`;
  }

  private async send(
    method: "GET" | "HEAD" | "PUT",
    url: string,
    what: string,
    extra: {
      headers?: Record<string, string>;
      body?: Uint8Array;
      transfer?: boolean;
    } = {},
  ): Promise<Response | null> {
    const overallTimeoutMs = extra.transfer
      ? this.options.transferTimeoutMs
      : this.options.requestTimeoutMs;
    let response: Response;
    try {
      response = await awsRequest({
        service: "s3",
        region: this.options.region,
        url,
        method,
        protocol: "s3",
        credentials: this.options.credentials,
        fetch: this.options.fetch,
        ...(extra.headers ? { headers: extra.headers } : {}),
        ...(extra.body ? { body: extra.body } : {}),
        requestTimeoutMs: Math.min(
          this.options.requestTimeoutMs,
          overallTimeoutMs,
        ),
        overallTimeoutMs,
        allowHttpErrors: true,
        mapBodyError: () =>
          new BlobError("unavailable", `S3 stopped sending ${what}`),
      });
    } catch (error) {
      if (!(error instanceof AwsRequestError)) throw error;
      this.options.logger?.warn("S3 blob request failed", { code: error.code });
      throw new BlobError(
        error.code === "CredentialsUnavailable" ? "denied" : "unavailable",
        `S3 could not be asked for ${what} (${error.code ?? error.status ?? "error"})`,
      );
    }
    if (response.ok) return response;
    const code = response.headers.get("x-amz-error-code") ?? undefined;
    if (
      method !== "PUT" &&
      (response.status === 404 ||
        code === "NoSuchKey" ||
        code === "NoSuchVersion")
    )
      return null;
    if (response.status === 403)
      throw new BlobError("denied", `S3 refused ${what} (${code ?? 403})`);
    if (code === "BadDigest" || code === "InvalidDigest")
      throw new BlobError(
        "corrupt",
        `S3 refused ${what}: the body changed on the way`,
      );
    if (code === "EntityTooLarge")
      throw new BlobError("too-large", `S3 refused ${what} as too large`);
    if (response.status === 400 && code === "InvalidArgument")
      throw new BlobError("invalid", `S3 refused ${what} (${code})`);
    throw new BlobError(
      "unavailable",
      `S3 answered ${what} with ${response.status}${code ? ` ${code}` : ""}`,
    );
  }

  private info(key: string, headers: Headers): BlobInfo {
    const sha256 = headers.get(SHA256_META);
    const size = headers.get("content-length");
    if (
      !sha256 ||
      !HEX64.test(sha256) ||
      size === null ||
      !/^\d{1,15}$/.test(size)
    )
      throw new BlobError(
        "corrupt",
        `${key} was not written by Seifert (no digest or size)`,
      );
    const version = headers.get("x-amz-version-id");
    return {
      key,
      size: Number(size),
      contentType: headers.get("content-type") ?? "application/octet-stream",
      sha256,
      ...(version && version !== "null" ? { version } : {}),
    };
  }

  async put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    options: BlobPutOptions,
  ): Promise<BlobWritten> {
    const url = this.url(key);
    const contentType = checkContentType(options.contentType);
    const bytes = await readBounded(body, this.options.maxObjectBytes);
    const sha256 = await sha256Hex(bytes);
    const response = await this.send("PUT", url, key, {
      transfer: true,
      body: bytes,
      headers: {
        "content-type": contentType,
        "x-amz-checksum-sha256": bytesToBase64(hexToBytes(sha256)),
        [SHA256_META]: sha256,
      },
    });
    const version = response?.headers.get("x-amz-version-id");
    await response?.body?.cancel().catch(() => {});
    return {
      key,
      size: bytes.byteLength,
      contentType,
      sha256,
      ...(version && version !== "null" ? { version } : {}),
    };
  }

  async head(key: string): Promise<BlobInfo | null> {
    const response = await this.send("HEAD", this.url(key), key);
    return response ? this.info(key, response.headers) : null;
  }

  async get(key: string, options: BlobGetOptions): Promise<BlobObject | null> {
    const maxBytes = Math.min(
      checkMaxBytes(options.maxBytes),
      this.options.maxObjectBytes,
    );
    if (
      options.version !== undefined &&
      !/^[A-Za-z0-9._+/=-]{1,1024}$/.test(options.version)
    )
      throw new BlobError("invalid", "not an S3 version ID");
    const query = options.version
      ? `?versionId=${encodeURIComponent(options.version)}`
      : "";
    const response = await this.send("GET", this.url(key, query), key, {
      transfer: true,
    });
    if (!response) return null;
    try {
      const info = this.info(key, response.headers);
      if (options.version !== undefined && info.version !== options.version)
        throw new BlobError("corrupt", "S3 answered with another version");
      if (!response.body)
        throw new BlobError("corrupt", `S3 sent no body for ${key}`);
      return {
        ...info,
        body: boundedBlobBody(response.body, maxBytes, info.size),
      };
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
  }
}
