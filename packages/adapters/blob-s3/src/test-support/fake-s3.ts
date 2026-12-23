import { base64ToBytes, bytesToBase64 } from "@moriyoshi/seifert-core";

/**
 * An offline fake of the S3 REST API for one versioned bucket (`PutObject`, `GetObject`,
 * `HeadObject`, virtual-hosted addressing), behind a `fetch` function. It checks that requests are
 * SigV4-signed (not the signature), verifies `x-amz-checksum-sha256` as S3 does (`BadDigest`),
 * keeps user metadata (`x-amz-meta-*`) and issues a version ID per write. The caller is assumed
 * to hold `s3:ListBucket`, so a missing key is a 404 `NoSuchKey` rather than a 403.
 */
interface StoredVersion {
  versionId: string;
  body: Uint8Array;
  headers: Record<string, string>;
}

const xmlError = (status: number, code: string) =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>x</Message></Error>`,
    { status, headers: { "content-type": "application/xml" } },
  );

export function fakeS3(bucket: string, region = "ap-northeast-1") {
  const objects = new Map<string, StoredVersion[]>();
  const calls: { method: string; url: string }[] = [];
  const state = { denyAll: false };
  let next = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    calls.push({ method, url: url.href });
    const headers = new Headers(init?.headers);
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "))
      return xmlError(403, "AccessDenied");
    if (state.denyAll) return xmlError(403, "AccessDenied");
    if (url.hostname !== `${bucket}.s3.${region}.amazonaws.com`)
      return xmlError(404, "NoSuchBucket");
    const key = decodeURIComponent(url.pathname.slice(1));
    if (method === "PUT") {
      const body = new Uint8Array(
        (init?.body as Uint8Array | undefined) ?? new Uint8Array(),
      );
      const claimed = headers.get("x-amz-checksum-sha256");
      if (claimed) {
        const actual = new Uint8Array(
          await crypto.subtle.digest("SHA-256", body),
        );
        if (bytesToBase64(actual) !== bytesToBase64(base64ToBytes(claimed)))
          return xmlError(400, "BadDigest");
      }
      const kept: Record<string, string> = {
        "content-type": headers.get("content-type") ?? "binary/octet-stream",
      };
      for (const [name, value] of headers)
        if (name.startsWith("x-amz-meta-")) kept[name] = value;
      const versionId = `v${++next}.${crypto.randomUUID().slice(0, 8)}`;
      const versions = objects.get(key) ?? [];
      versions.push({ versionId, body, headers: kept });
      objects.set(key, versions);
      return new Response(null, {
        status: 200,
        headers: { "x-amz-version-id": versionId },
      });
    }
    const versions = objects.get(key) ?? [];
    const wanted = url.searchParams.get("versionId");
    const version =
      wanted === null
        ? versions.at(-1)
        : versions.find((v) => v.versionId === wanted);
    if (!version)
      return method === "HEAD"
        ? new Response(null, { status: 404 })
        : xmlError(404, wanted === null ? "NoSuchKey" : "NoSuchVersion");
    return new Response(method === "HEAD" ? null : (version.body as BodyInit), {
      status: 200,
      headers: {
        ...version.headers,
        "content-length": String(version.body.length),
        "x-amz-version-id": version.versionId,
      },
    });
  };
  return { fetch, calls, objects, state };
}
