import { awsRequest } from "@moriyoshi/seifert-aws-signing";

/**
 * Helpers for the opt-in tests against winterbaume (an AWS emulator): `SEIFERT_TEST_WINTERBAUME`
 * names its loopback origin, and the tests that read it are skipped without it, so `pnpm test`
 * needs no emulator. These only create what Terraform would (buckets, keys, a table); the
 * adapters under test make their own requests.
 */
export const WINTERBAUME_REGION = "ap-northeast-1";
export const winterbaumeCredentials = () => ({
  accessKeyId: "AKIDWINTERBAUME0000",
  secretAccessKey: "winterbaume-secret-key-for-tests",
});

/** The emulator's origin from the environment value, refused unless it is a loopback origin. */
export function winterbaumeEndpoint(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  const url = new URL(value);
  if (url.hostname !== "127.0.0.1" || url.origin !== value)
    throw new Error(
      "SEIFERT_TEST_WINTERBAUME must be a loopback origin (http://127.0.0.1:<port>)",
    );
  return value;
}

/** A unique, valid resource name for one test run. */
export function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function call(
  endpoint: string,
  service: "s3" | "kms" | "dynamodb",
  method: string,
  path: string,
  options: {
    body?: string;
    headers?: Record<string, string>;
    target?: string;
  } = {},
): Promise<string> {
  const response = await awsRequest({
    service,
    region: WINTERBAUME_REGION,
    url: `${endpoint}${path}`,
    method,
    ...(options.body === undefined ? {} : { body: options.body }),
    protocol: options.target ? "json" : "s3",
    headers: {
      ...(options.target
        ? {
            "content-type":
              service === "dynamodb"
                ? "application/x-amz-json-1.0"
                : "application/x-amz-json-1.1",
            "x-amz-target": options.target,
          }
        : {}),
      ...options.headers,
    },
    credentials: winterbaumeCredentials,
    allowHttpErrors: true,
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(`${service} ${method} ${path}: ${response.status} ${text}`);
  return text;
}

/** A bucket as the HCL makes it: versioned, or with Object Lock (compliance, one day). */
export async function createBucket(
  endpoint: string,
  bucket: string,
  options: { versioned?: boolean; objectLock?: boolean } = {},
): Promise<void> {
  await call(endpoint, "s3", "PUT", `/${bucket}`, {
    body: `<CreateBucketConfiguration><LocationConstraint>${WINTERBAUME_REGION}</LocationConstraint></CreateBucketConfiguration>`,
    ...(options.objectLock
      ? { headers: { "x-amz-bucket-object-lock-enabled": "true" } }
      : {}),
  });
  if (options.versioned || options.objectLock)
    await call(endpoint, "s3", "PUT", `/${bucket}?versioning`, {
      body: "<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>",
    });
  if (options.objectLock)
    await call(endpoint, "s3", "PUT", `/${bucket}?object-lock`, {
      body: "<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Days>1</Days></DefaultRetention></Rule></ObjectLockConfiguration>",
    });
}

/** Put an object; its version ID when the bucket keeps versions. */
export async function putObject(
  endpoint: string,
  bucket: string,
  key: string,
  body: Uint8Array,
): Promise<string | undefined> {
  const response = await awsRequest({
    service: "s3",
    region: WINTERBAUME_REGION,
    url: `${endpoint}/${bucket}/${key}`,
    method: "PUT",
    body,
    protocol: "s3",
    credentials: winterbaumeCredentials,
  });
  await response.arrayBuffer();
  return response.headers.get("x-amz-version-id") ?? undefined;
}

/** Read an object's text, or undefined when it is not there. */
export async function getObject(
  endpoint: string,
  bucket: string,
  key: string,
): Promise<string | undefined> {
  const response = await awsRequest({
    service: "s3",
    region: WINTERBAUME_REGION,
    url: `${endpoint}/${bucket}/${key}`,
    method: "GET",
    protocol: "s3",
    credentials: winterbaumeCredentials,
    allowHttpErrors: true,
  });
  const text = await response.text();
  return response.ok ? text : undefined;
}

/** A KMS key: `SYMMETRIC_DEFAULT` for the vault's data keys, `HMAC_256` for its MACs. Its ARN. */
export async function createKmsKey(
  endpoint: string,
  spec: "SYMMETRIC_DEFAULT" | "HMAC_256",
): Promise<string> {
  const text = await call(endpoint, "kms", "POST", "/", {
    body: JSON.stringify({
      KeySpec: spec,
      KeyUsage: spec === "HMAC_256" ? "GENERATE_VERIFY_MAC" : "ENCRYPT_DECRYPT",
    }),
    target: "TrentService.CreateKey",
  });
  return (JSON.parse(text) as { KeyMetadata: { Arn: string } }).KeyMetadata.Arn;
}

/** A DynamoDB table of the given shape (`CreateTable`'s input without the name). */
export async function createTable(
  endpoint: string,
  table: string,
  shape: Record<string, unknown>,
): Promise<void> {
  await call(endpoint, "dynamodb", "POST", "/", {
    body: JSON.stringify({ TableName: table, ...shape }),
    target: "DynamoDB_20120810.CreateTable",
  });
}
