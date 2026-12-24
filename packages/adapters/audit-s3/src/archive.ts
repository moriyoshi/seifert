import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  AUDIT_ARCHIVE_KEY,
  type AuditArchive,
  AuditArchiveError,
  bytesToBase64,
  type Logger,
} from "@moriyoshi/seifert-core";

export interface S3AuditArchiveOptions {
  bucket: string;
  region: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
  logger?: Logger;
}

/**
 * Write-once objects in the Object Lock bucket: one `PutObject` with `If-None-Match: *` (S3's
 * conditional write: an existing key answers `412 PreconditionFailed`, or `409
 * ConditionalRequestConflict` while another write of it is in flight) and `x-amz-checksum-sha256`
 * (Object Lock buckets require an integrity checksum on writes). Keys are the exporter's layout
 * only (`AUDIT_ARCHIVE_KEY`), refused before any request otherwise.
 */
export class S3AuditArchive implements AuditArchive {
  private readonly origin: URL;
  constructor(private readonly options: S3AuditArchiveOptions) {
    this.origin = new URL(
      options.endpoint ?? `https://s3.${options.region}.amazonaws.com`,
    );
  }

  private url(key: string): string {
    // `audit/<stack>/<ts>-<id>.json`, `decisions/<stack>/<plan>/<id>.json`: nothing to encode.
    return this.options.forcePathStyle
      ? `${this.origin.origin}/${this.options.bucket}/${key}`
      : `${this.origin.protocol}//${this.options.bucket}.${this.origin.host}/${key}`;
  }

  async putOnce(key: string, body: Uint8Array): Promise<"written" | "exists"> {
    if (!AUDIT_ARCHIVE_KEY.test(key))
      throw new AuditArchiveError(
        "invalid",
        `not an audit archive key: ${key}`,
      );
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", body as BufferSource),
    );
    let response: Response;
    try {
      response = await awsRequest({
        service: "s3",
        region: this.options.region,
        url: this.url(key),
        method: "PUT",
        protocol: "s3",
        body,
        headers: {
          "content-type": "application/json",
          "if-none-match": "*",
          "x-amz-checksum-sha256": bytesToBase64(digest),
        },
        credentials: this.options.credentials,
        fetch: this.options.fetch,
        requestTimeoutMs: this.options.requestTimeoutMs ?? 10_000,
        overallTimeoutMs: this.options.requestTimeoutMs ?? 25_000,
        allowHttpErrors: true,
      });
    } catch (error) {
      if (!(error instanceof AwsRequestError)) throw error;
      this.options.logger?.warn("audit archive write failed", {
        code: error.code,
      });
      throw new AuditArchiveError(
        "unavailable",
        `S3 could not be asked (${error.code ?? error.status ?? "error"})`,
      );
    }
    await response.body?.cancel().catch(() => {});
    if (response.ok) return "written";
    const code = response.headers.get("x-amz-error-code") ?? undefined;
    if (response.status === 412) return "exists";
    if (response.status === 403)
      throw new AuditArchiveError(
        "denied",
        `S3 refused the write (${code ?? 403})`,
      );
    throw new AuditArchiveError(
      "unavailable",
      `S3 answered ${response.status}${code ? ` ${code}` : ""}`,
    );
  }
}
