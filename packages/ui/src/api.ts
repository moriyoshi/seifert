/**
 * The BFF client: same-origin `fetch` under `/api/v1`, the proxy's session cookie sent by the
 * browser (never a Bearer token), and every write with `X-Seifert-Csrf: 1` and a JSON body.
 */
import type { ApiErrorBody } from "./api-types.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly issues: { path: string; message: string }[] = [],
  ) {
    super(message);
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The request a call makes (exported for the tests). */
export function requestInit(method: string, body?: unknown): RequestInit {
  const write = method !== "GET" && method !== "HEAD";
  return {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(write
        ? { "x-seifert-csrf": "1", "content-type": "application/json" }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

export async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  fetchImpl: Fetch = (input, init) => fetch(input, init),
): Promise<T> {
  const response = await fetchImpl(`/api/v1${path}`, requestInit(method, body));
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const error = (parsed as ApiErrorBody | undefined)?.error;
    throw new ApiError(
      response.status,
      error?.code ?? "unavailable",
      error?.message ?? `the dashboard answered ${response.status}`,
      error?.issues ?? [],
    );
  }
  return parsed as T;
}

export const get = <T>(path: string) => call<T>("GET", path);
export const post = <T>(path: string, body?: unknown) =>
  call<T>("POST", path, body ?? {});
