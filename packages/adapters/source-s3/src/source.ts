import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  boundedBody,
  contentLength,
  type Logger,
  type PinnedS3Source,
  type PinnedSource,
  type ResolveOptions,
  requirePinned,
  type Source,
  type SourceArchive,
  SourceError,
  type SourceRequest,
  type StackSource,
  sourceRequestIssues,
} from "@moriyoshi/seifert-core";

export interface S3SourceOptions {
  region: string;
  /** An emulator or VPC endpoint: an origin with no path, query or credentials. */
  endpoint?: string;
  forcePathStyle?: boolean;
  locations: readonly { bucket: string; prefix: string }[];
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  maxArchiveBytes: number;
  requestTimeoutMs: number;
  archiveTimeoutMs: number;
  fetch?: typeof fetch;
  logger?: Logger;
}

/** S3's own percent-encoding of a key's path: every segment encoded, `/` kept. */
const encodeKey = (key: string) =>
  key
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");

/**
 * The versioned S3 source (ARCHITECTURE.md, "Sources"): one `.tar.gz` object per stack, pinned by
 * its `versionId`. `resolve` requires the bucket's versioning to be `Enabled` and the object to
 * have a real version ID (`null` marks an object written while versioning was off, which can be
 * overwritten in place). `fetch` reads that version only and checks S3 answered with it. Both
 * refuse a bucket or key outside the selection's `locations`. Requests are SigV4-signed with
 * `fetch`; there is no AWS SDK.
 */
export class S3Source implements Source {
  readonly kind = "s3" as const;
  private readonly endpoint: URL;

  constructor(private readonly options: S3SourceOptions) {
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
      throw new Error("source-s3: invalid S3 endpoint");
    this.endpoint = url;
  }

  private objectUrl(bucket: string, key: string, query = ""): string {
    const path = key ? `/${encodeKey(key)}` : "/";
    if (this.options.forcePathStyle)
      return `${this.endpoint.origin}/${bucket}${path}${query}`;
    return `${this.endpoint.protocol}//${bucket}.${this.endpoint.host}${path}${query}`;
  }

  private checkLocation(bucket: string, key: string): void {
    if (
      !this.options.locations.some(
        (location) =>
          location.bucket === bucket && key.startsWith(location.prefix),
      )
    )
      throw new SourceError(
        "not-allowed",
        `s3://${bucket}/${key} is outside this source's locations`,
        "source.key",
      );
  }

  private async send(
    method: "GET" | "HEAD",
    url: string,
    what: string,
    overallTimeoutMs = this.options.requestTimeoutMs,
  ): Promise<Response> {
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
        requestTimeoutMs: Math.min(
          this.options.requestTimeoutMs,
          overallTimeoutMs,
        ),
        overallTimeoutMs,
        allowHttpErrors: true,
        mapBodyError: () =>
          new SourceError("unavailable", `S3 stopped sending ${what}`),
      });
    } catch (error) {
      if (!(error instanceof AwsRequestError)) throw error;
      this.options.logger?.warn("S3 source request failed", {
        code: error.code,
      });
      throw new SourceError(
        error.code === "CredentialsUnavailable" ? "denied" : "unavailable",
        `S3 could not be asked for ${what} (${error.code ?? error.status ?? "error"})`,
      );
    }
    if (response.ok) return response;
    const code = response.headers.get("x-amz-error-code") ?? undefined;
    if (
      response.status === 404 ||
      response.status === 405 ||
      code === "NoSuchKey" ||
      code === "NoSuchVersion" ||
      code === "NoSuchBucket"
    )
      throw new SourceError(
        "not-found",
        `${what} does not exist`,
        "source.key",
      );
    if (response.status === 403)
      throw new SourceError("denied", `S3 refused ${what} (${code ?? 403})`);
    if (response.status === 400 && code === "InvalidArgument")
      throw new SourceError("not-found", `${what} does not exist`, "versionId");
    if (response.status === 429 || response.status >= 500)
      throw new SourceError(
        "unavailable",
        `S3 failed ${what} (${response.status})`,
      );
    throw new SourceError(
      "corrupt",
      `S3 answered ${what} with ${response.status}${code ? ` ${code}` : ""}`,
    );
  }

  async resolve(
    stack: StackSource,
    request: SourceRequest,
    options: ResolveOptions = {},
  ): Promise<PinnedSource> {
    if (stack.kind !== "s3")
      throw new SourceError(
        "invalid",
        `an S3 source cannot resolve a ${stack.kind} stack`,
        "source.kind",
      );
    const issues = sourceRequestIssues(stack, request, options);
    if (issues.length)
      throw new SourceError(
        "invalid",
        issues.map((i) => `${i.path}: ${i.message}`).join("; "),
        issues[0]?.path,
      );
    const { bucket, key } = stack;
    this.checkLocation(bucket, key);

    const versioning = await this.send(
      "GET",
      this.objectUrl(bucket, "", "?versioning"),
      `bucket ${bucket}'s versioning`,
    );
    const status = /<Status>\s*(Enabled|Suspended)\s*<\/Status>/.exec(
      await versioning.text(),
    )?.[1];
    if (status !== "Enabled")
      throw new SourceError(
        "invalid",
        `bucket ${bucket} must have versioning enabled (it is ${status?.toLowerCase() ?? "off"}): only a version ID pins an object`,
        "source.bucket",
      );

    const query = request.versionId
      ? `?versionId=${encodeURIComponent(request.versionId)}`
      : "";
    const head = await this.send(
      "HEAD",
      this.objectUrl(bucket, key, query),
      `s3://${bucket}/${key}`,
    );
    if (head.headers.get("x-amz-delete-marker") === "true")
      throw new SourceError(
        "not-found",
        `s3://${bucket}/${key} is deleted`,
        "source.key",
      );
    const versionId = head.headers.get("x-amz-version-id");
    if (!versionId || versionId === "null")
      throw new SourceError(
        "invalid",
        `s3://${bucket}/${key} has no version ID (it was written while versioning was off); upload it again`,
        "source.key",
      );
    if (request.versionId !== undefined && versionId !== request.versionId)
      throw new SourceError(
        "corrupt",
        "S3 answered with another version",
        "versionId",
      );
    const size = contentLength(head.headers);
    if (size !== undefined && size > this.options.maxArchiveBytes)
      throw new SourceError(
        "too-large",
        `s3://${bucket}/${key} is ${size} bytes, over the limit of ${this.options.maxArchiveBytes}`,
        "source.key",
      );
    const pinned = {
      kind: "s3" as const,
      type: stack.type,
      bucket,
      key,
      versionId,
      path: stack.path,
      scope: stack.scope,
    };
    // A version ID S3 issued but the pinned schema would refuse is not pinnable.
    requirePinned(pinned, "s3");
    return pinned;
  }

  async mint(pinned: PinnedSource): Promise<null> {
    requirePinned(pinned, "s3");
    return null;
  }

  async fetch(pinned: PinnedSource): Promise<SourceArchive> {
    const source = requirePinned(pinned, "s3") as PinnedS3Source;
    const { bucket, key, versionId } = source;
    try {
      this.checkLocation(bucket, key);
    } catch (error) {
      if (error instanceof SourceError)
        throw new SourceError("denied", error.message, error.path);
      throw error;
    }
    const response = await this.send(
      "GET",
      this.objectUrl(
        bucket,
        key,
        `?versionId=${encodeURIComponent(versionId)}`,
      ),
      `s3://${bucket}/${key} version ${versionId}`,
      this.options.archiveTimeoutMs,
    );
    if (response.headers.get("x-amz-version-id") !== versionId) {
      await response.body?.cancel().catch(() => {});
      throw new SourceError(
        "corrupt",
        "S3 answered with another version",
        "source.versionId",
      );
    }
    if (!response.body) throw new SourceError("corrupt", "S3 sent no archive");
    return {
      format: "tar.gz",
      stripTopLevel: false,
      body: boundedBody(
        response.body,
        this.options.maxArchiveBytes,
        contentLength(response.headers),
      ),
    };
  }
}
