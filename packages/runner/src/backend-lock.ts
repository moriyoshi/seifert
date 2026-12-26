import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";

/**
 * Reading the state lock an `s3` backend holds, for a force-unlock job whose runner recorded no
 * lock ID (a killed Terraform usually prints none). Terraform's S3 backend locks in one or both of:
 *
 * - **the S3 lock file** (`use_lockfile = true`, Terraform 1.10 and later): an object at the state
 *   key plus `.tflock`, holding the lock info as JSON (`{"ID": ...}`);
 * - **a DynamoDB table** (`dynamodb_table`, deprecated by Terraform): an item whose `LockID` is
 *   `<bucket>/<key>` and whose `Info` is the lock info as JSON.
 *
 * Only the default workspace is read (the runner selects no other), and a backend with custom
 * endpoints is refused: the runner would sign requests to wherever they point. The one exception is
 * the runner's own emulator (`SEIFERT_AWS_ENDPOINT`, `endpoint` here): a backend whose endpoints all
 * name exactly that origin is read there, path-style. Other backend types are refused with a
 * message (Later: any that a deployment's stacks use).
 */
export interface BackendLockOptions {
  credentials: () => Promise<AwsCredentials>;
  /** The region when the backend names none (the stack's). */
  region: string;
  /** The emulator the runner was pointed at by its operator (`SEIFERT_AWS_ENDPOINT`). */
  endpoint?: string;
  fetch?: typeof fetch;
}

const origin = (value: string) => value.replace(/\/+$/, "");

/** The endpoint values a backend sets (`endpoint`, `endpoints.*`, `*_endpoint`). */
function endpointValues(config: Record<string, unknown>): unknown[] {
  const values: unknown[] = [];
  for (const [name, value] of Object.entries(config))
    if (name === "endpoints" && value && typeof value === "object")
      values.push(...Object.values(value));
    else if (name === "endpoint" || name.endsWith("_endpoint"))
      values.push(value);
  return values.filter((v) => v !== undefined && v !== null);
}

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const ENDPOINT_SETTINGS = [
  "endpoint",
  "endpoints",
  "dynamodb_endpoint",
  "sts_endpoint",
  "iam_endpoint",
  "force_path_style",
  "use_path_style",
];

function lockInfoId(text: string): string | null {
  let info: unknown;
  try {
    info = JSON.parse(text);
  } catch {
    throw new Error("the backend's lock info is not JSON");
  }
  const id = (info as { ID?: unknown } | null)?.ID;
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id))
    throw new Error("the backend's lock info carries no usable ID");
  return id;
}

export async function backendLockId(
  backend: { type: string; config: Record<string, unknown> },
  options: BackendLockOptions,
): Promise<string | null> {
  if (backend.type !== "s3")
    throw new Error(
      `reading the lock of a ${backend.type} backend is not supported; force-unlock it with the lock ID by hand`,
    );
  const config = backend.config;
  const emulator = options.endpoint ? origin(options.endpoint) : undefined;
  // Pointed at the operator's emulator: endpoints are allowed only when they all name it.
  const atEmulator =
    emulator !== undefined &&
    endpointValues(config).every(
      (value) => typeof value === "string" && origin(value) === emulator,
    );
  for (const setting of ENDPOINT_SETTINGS)
    if (
      !atEmulator &&
      config[setting] !== undefined &&
      config[setting] !== null &&
      config[setting] !== false
    )
      throw new Error(
        `the backend sets ${setting}; the runner reads only AWS's own endpoints`,
      );
  const bucket = config.bucket;
  const key = config.key;
  if (
    typeof bucket !== "string" ||
    !BUCKET.test(bucket) ||
    bucket.includes("..")
  )
    throw new Error("the backend's bucket is not a bucket name");
  if (
    typeof key !== "string" ||
    !key ||
    key.split("/").some((s) => !s || s === ".." || s === ".")
  )
    throw new Error("the backend's key is not an object key");
  const region =
    typeof config.region === "string" &&
    /^[a-z]{2}(?:-[a-z]+)+-\d$/.test(config.region)
      ? config.region
      : options.region;
  const suffix = region.startsWith("cn-")
    ? "amazonaws.com.cn"
    : "amazonaws.com";
  if (config.use_lockfile === true) {
    const path = `${key}.tflock`.split("/").map(encodeURIComponent).join("/");
    try {
      const response = await awsRequest({
        service: "s3",
        region,
        url: atEmulator
          ? `${emulator}/${bucket}/${path}`
          : `https://${bucket}.s3.${region}.${suffix}/${path}`,
        method: "GET",
        protocol: "s3",
        credentials: options.credentials,
        fetch: options.fetch,
      });
      return lockInfoId(await response.text());
    } catch (error) {
      if (!(error instanceof AwsRequestError)) throw error;
      if (error.status !== 404 && error.code !== "NoSuchKey")
        throw new Error(
          `S3 refused reading the lock file (${error.code ?? error.status})`,
        );
      // No lock file: the DynamoDB table (if any) may still hold one.
    }
  }
  const table = config.dynamodb_table;
  if (typeof table === "string" && table) {
    let response: Response;
    try {
      response = await awsRequest({
        service: "dynamodb",
        region,
        url: atEmulator
          ? `${emulator}/`
          : `https://dynamodb.${region}.${suffix}/`,
        method: "POST",
        protocol: "json",
        body: JSON.stringify({
          TableName: table,
          Key: { LockID: { S: `${bucket}/${key}` } },
          ConsistentRead: true,
        }),
        headers: {
          "content-type": "application/x-amz-json-1.0",
          "x-amz-target": "DynamoDB_20120810.GetItem",
        },
        credentials: options.credentials,
        fetch: options.fetch,
      });
    } catch (error) {
      if (!(error instanceof AwsRequestError)) throw error;
      throw new Error(
        `DynamoDB refused reading the lock table (${error.code ?? error.status})`,
      );
    }
    const item = (
      (await response.json()) as { Item?: { Info?: { S?: unknown } } }
    ).Item;
    if (!item) return null;
    if (typeof item.Info?.S !== "string")
      throw new Error("the lock table's item carries no lock info");
    return lockInfoId(item.Info.S);
  }
  return null;
}
