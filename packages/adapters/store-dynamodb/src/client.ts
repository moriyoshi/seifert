// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/adapters/store-dynamodb/src/runtime.ts
// (the endpoint check and `DynamoStore.request`) and src/repository-base.ts (item size and string/number
// attributes) at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import type { Logger } from "@moriyoshi/seifert-core";
import {
  DynamoItemTooLargeError,
  DynamoStoreAccessDeniedError,
  DynamoStoreError,
  DynamoStoreThrottledError,
  DynamoStoreUnavailableError,
  DynamoTransactionCanceledError,
} from "./errors.js";

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as ObjectValue)
    : undefined;

/** Items use string and number attributes only. */
export type AttributeValue = { S: string } | { N: string };
export type Item = Record<string, AttributeValue>;
export const s = (value: string): AttributeValue => ({ S: value });
export const n = (value: number): AttributeValue => {
  if (!Number.isFinite(value)) throw new TypeError("not a finite number");
  return { N: String(value) };
};
export function str(item: Item | undefined, name: string): string | undefined {
  const value = item?.[name];
  return value && "S" in value ? value.S : undefined;
}
export function num(item: Item | undefined, name: string): number | undefined {
  const value = item?.[name];
  return value && "N" in value ? Number(value.N) : undefined;
}

const MAX_ITEM_BYTES = 400 * 1024;
/** Refuse an item over DynamoDB's 400 KiB limit before it is sent. */
export function assertItemSize(item: Item): void {
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const [name, value] of Object.entries(item))
    bytes +=
      encoder.encode(name).length +
      encoder.encode("S" in value ? value.S : value.N).length;
  if (bytes > MAX_ITEM_BYTES)
    throw new DynamoItemTooLargeError("DynamoDB item exceeds 400 KiB");
}

export interface DynamoClientOptions {
  table: string;
  region: string;
  /** An emulator or VPC endpoint: an origin with no path, query or credentials. */
  endpoint?: string;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  fetch?: typeof fetch;
  logger?: Logger;
  requestTimeoutMs?: number;
  overallTimeoutMs?: number;
}

/** A signed DynamoDB JSON client (`DynamoDB_20120810`), with errtraq's failure mapping. */
export class DynamoClient {
  readonly table: string;
  private readonly endpoint: string;
  constructor(private readonly options: DynamoClientOptions) {
    if (!options.table || !options.region)
      throw new Error("DynamoDB store table and region are required");
    const url = new URL(
      options.endpoint ??
        `https://dynamodb.${options.region}.${options.region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}`,
    );
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      throw new Error("Invalid DynamoDB store endpoint");
    this.endpoint = url.origin;
    this.table = options.table;
  }

  async request(action: string, input: ObjectValue): Promise<ObjectValue> {
    try {
      const response = await awsRequest({
        service: "dynamodb",
        region: this.options.region,
        url: `${this.endpoint}/`,
        method: "POST",
        body: JSON.stringify(input),
        protocol: "json",
        headers: {
          "content-type": "application/x-amz-json-1.0",
          "x-amz-target": `DynamoDB_20120810.${action}`,
        },
        credentials: this.options.credentials,
        fetch: this.options.fetch,
        requestTimeoutMs: this.options.requestTimeoutMs,
        overallTimeoutMs: this.options.overallTimeoutMs,
        // A transaction carries a ClientRequestToken, so retries are idempotent and a
        // cancellation's reasons are read from the body.
        allowHttpErrors:
          action === "TransactWriteItems" &&
          typeof input.ClientRequestToken === "string",
      });
      let result: unknown;
      try {
        result = await response.json();
      } catch {
        throw new DynamoStoreError("Invalid DynamoDB response");
      }
      const data = object(result);
      if (!data) throw new DynamoStoreError("Invalid DynamoDB response");
      if (!response.ok) {
        const code = response.headers.get("x-amz-error-code");
        if (code === "TransactionCanceledException") {
          const reasons = Array.isArray(data.CancellationReasons)
            ? data.CancellationReasons.map((value: unknown) => {
                const reason = object(value);
                return typeof reason?.Code === "string" &&
                  /^[A-Za-z]+$/.test(reason.Code)
                  ? { code: reason.Code }
                  : {};
              })
            : [];
          throw new DynamoTransactionCanceledError(reasons);
        }
        throw new AwsRequestError(
          "dynamodb",
          code ?? undefined,
          response.status,
          response.status === 429 ||
            response.status >= 500 ||
            [
              "ProvisionedThroughputExceededException",
              "ThrottlingException",
              "RequestLimitExceeded",
              "Throttling",
              "TransactionInProgressException",
            ].includes(code ?? ""),
          response.status >= 500 || code === "TransactionInProgressException",
        );
      }
      return data;
    } catch (error) {
      if (!(error instanceof AwsRequestError)) throw error;
      this.options.logger?.warn("DynamoDB store request failed", {
        code: error.code,
        retryable: error.retryable,
      });
      const args = [
        "DynamoDB store request failed",
        error.code,
        error.retryable,
        error.ambiguous,
      ] as const;
      if (
        error.status === 403 ||
        error.code === "AccessDeniedException" ||
        error.code === "CredentialsUnavailable"
      )
        throw new DynamoStoreAccessDeniedError(...args);
      if (error.retryable && error.status !== undefined && error.status < 500)
        throw new DynamoStoreThrottledError(...args);
      if (error.retryable || error.code === "Timeout")
        throw new DynamoStoreUnavailableError(...args);
      throw new DynamoStoreError(...args);
    }
  }
}
