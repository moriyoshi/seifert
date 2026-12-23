/**
 * A fake S3 behind a `fetch` function, for offline tests: bucket versioning, object versions
 * (including the `null` version of objects written while versioning was off) and delete markers.
 * It checks requests are SigV4-signed, not the signature itself.
 */

export interface FakeObjectVersion {
  versionId: string;
  body?: Uint8Array;
  deleteMarker?: boolean;
}

export interface FakeBucket {
  versioning?: "Enabled" | "Suspended";
  /** Versions per key, newest last. */
  objects: Record<string, FakeObjectVersion[]>;
}

export interface Call {
  method: string;
  url: string;
}

const xmlError = (status: number, code: string) =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>x</Message></Error>`,
    { status, headers: { "content-type": "application/xml" } },
  );

export function fakeS3(
  buckets: Record<string, FakeBucket>,
  region = "ap-northeast-1",
) {
  const calls: Call[] = [];
  const state = { oversize: false, wrongVersion: false };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    calls.push({ method, url: url.href });
    const headers = new Headers(init?.headers);
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "))
      return xmlError(403, "AccessDenied");
    const suffix = `.s3.${region}.amazonaws.com`;
    if (!url.hostname.endsWith(suffix)) return xmlError(400, "InvalidRequest");
    const name = url.hostname.slice(0, -suffix.length);
    const bucket = buckets[name];
    if (!bucket) return xmlError(404, "NoSuchBucket");
    if (url.pathname === "/" && url.searchParams.has("versioning")) {
      const status = bucket.versioning
        ? `<Status>${bucket.versioning}</Status>`
        : "";
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${status}</VersioningConfiguration>`,
        { status: 200 },
      );
    }
    const key = url.pathname
      .slice(1)
      .split("/")
      .map(decodeURIComponent)
      .join("/");
    const versions = bucket.objects[key] ?? [];
    const wanted = url.searchParams.get("versionId");
    const version =
      wanted === null
        ? versions.at(-1)
        : versions.find((v) => v.versionId === wanted);
    if (!version)
      return method === "HEAD"
        ? new Response(null, { status: 404 })
        : xmlError(404, wanted === null ? "NoSuchKey" : "NoSuchVersion");
    if (version.deleteMarker) {
      if (wanted !== null) return xmlError(405, "MethodNotAllowed");
      return new Response(null, {
        status: 404,
        headers: {
          "x-amz-delete-marker": "true",
          "x-amz-version-id": version.versionId,
        },
      });
    }
    const body = state.oversize
      ? new Uint8Array((version.body?.length ?? 0) + 4096)
      : (version.body ?? new Uint8Array());
    const responseHeaders = {
      "content-length": String(body.length),
      "x-amz-version-id": state.wrongVersion ? "other" : version.versionId,
      etag: '"etag"',
    };
    return new Response(method === "HEAD" ? null : (body as BodyInit), {
      status: 200,
      headers: responseHeaders,
    });
  };
  return { fetch, calls, state };
}
