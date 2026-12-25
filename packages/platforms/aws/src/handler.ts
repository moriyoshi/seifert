import { handleStepEvent } from "@moriyoshi/seifert-core";
import { type DeployedRuntime, deployedRuntime } from "./runtime.js";

/**
 * The Lambda entry point of every control-plane function (`seifert build` bundles it as
 * `index.handler`). One function may serve api and steps together (`SEIFERT_ROLES`), so the event
 * decides: an API Gateway HTTP API event (payload format 2.0) goes to the api app, an ALB target
 * group event (multi-value headers) to the dashboard app (S10; only the load balancer may invoke
 * the dashboard function, through its target group), a step event (`{ step, state }`, from the
 * state machine) to the workflow. Anything else is refused.
 */

/** API Gateway HTTP API's payload format 2.0 (the parts the API reads). */
export interface HttpApiEvent {
  version: "2.0";
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  cookies?: string[];
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: { http: { method: string }; domainName?: string };
}
export interface HttpApiResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: boolean;
}

export function isHttpApiEvent(event: unknown): event is HttpApiEvent {
  return (
    typeof event === "object" &&
    event !== null &&
    (event as { version?: unknown }).version === "2.0" &&
    typeof (event as { rawPath?: unknown }).rawPath === "string" &&
    typeof (event as HttpApiEvent).requestContext?.http?.method === "string"
  );
}

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The Web `Request` of an HTTP API event. */
export function requestOf(event: HttpApiEvent): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {}))
    if (value !== undefined) headers.set(name, value);
  if (event.cookies?.length) headers.set("cookie", event.cookies.join("; "));
  const host = event.requestContext.domainName ?? headers.get("host") ?? "api";
  const url = `https://${host}${event.rawPath}${event.rawQueryString ? `?${event.rawQueryString}` : ""}`;
  const method = event.requestContext.http.method.toUpperCase();
  const body =
    event.body === undefined || method === "GET" || method === "HEAD"
      ? undefined
      : event.isBase64Encoded
        ? decodeBase64(event.body)
        : event.body;
  return new Request(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body: body as BodyInit }),
  });
}

/** The HTTP API result of a Web `Response` (JSON bodies, so text). */
export async function resultOf(response: Response): Promise<HttpApiResult> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return {
    statusCode: response.status,
    headers,
    body: await response.text(),
    isBase64Encoded: false,
  };
}

/** An ALB target group's Lambda event with multi-value headers (the parts the dashboard reads). */
export interface AlbEvent {
  requestContext: { elb: { targetGroupArn: string } };
  httpMethod: string;
  path: string;
  multiValueQueryStringParameters?: Record<string, string[]> | null;
  multiValueHeaders?: Record<string, string[] | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
}
export interface AlbResult {
  statusCode: number;
  statusDescription: string;
  multiValueHeaders: Record<string, string[]>;
  body: string;
  isBase64Encoded: boolean;
}

export function isAlbEvent(event: unknown): event is AlbEvent {
  return (
    typeof event === "object" &&
    event !== null &&
    typeof (event as AlbEvent).requestContext?.elb?.targetGroupArn ===
      "string" &&
    typeof (event as AlbEvent).httpMethod === "string" &&
    typeof (event as AlbEvent).path === "string"
  );
}

/**
 * The Web `Request` of an ALB event. The load balancer passes the path and the query string as
 * the client sent them (percent-encoded), so they are joined, not re-encoded.
 */
export function albRequestOf(event: AlbEvent): Request {
  const headers = new Headers();
  for (const [name, values] of Object.entries(event.multiValueHeaders ?? {}))
    for (const value of values ?? []) headers.append(name, value);
  const query = Object.entries(event.multiValueQueryStringParameters ?? {})
    .flatMap(([name, values]) => values.map((value) => `${name}=${value}`))
    .join("&");
  const host = headers.get("host") ?? "dashboard";
  const method = event.httpMethod.toUpperCase();
  const body =
    event.body === undefined ||
    event.body === null ||
    method === "GET" ||
    method === "HEAD"
      ? undefined
      : event.isBase64Encoded
        ? decodeBase64(event.body)
        : event.body;
  return new Request(
    `https://${host}${event.path}${query ? `?${query}` : ""}`,
    {
      method,
      headers,
      ...(body === undefined ? {} : { body: body as BodyInit }),
    },
  );
}

const TEXT = /^(?:text\/|application\/(?:json|javascript)|image\/svg\+xml)/;
function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
/** The ALB result of a Web `Response`: text bodies as they are, others base64-encoded. */
export async function albResultOf(response: Response): Promise<AlbResult> {
  const multiValueHeaders: Record<string, string[]> = {};
  response.headers.forEach((value, name) => {
    const list = multiValueHeaders[name] ?? [];
    list.push(value);
    multiValueHeaders[name] = list;
  });
  const type = response.headers.get("content-type") ?? "";
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = TEXT.test(type) || bytes.length === 0;
  return {
    statusCode: response.status,
    statusDescription: `${response.status} ${response.statusText || "OK"}`,
    multiValueHeaders,
    body: text ? new TextDecoder().decode(bytes) : encodeBase64(bytes),
    isBase64Encoded: !text,
  };
}

let runtime: Promise<DeployedRuntime> | undefined;

/** Dispatch one event to the role it is for. */
export async function dispatch(
  deployed: DeployedRuntime,
  event: unknown,
): Promise<unknown> {
  if (isHttpApiEvent(event)) {
    // The dashboard is never behind the HTTP API: it takes proxy assertions only.
    if (!deployed.api) throw new Error("this function serves no api role");
    return resultOf(await deployed.api.fetch(requestOf(event)));
  }
  if (isAlbEvent(event)) {
    if (!deployed.dashboard)
      throw new Error("this function serves no dashboard role");
    return albResultOf(await deployed.dashboard.fetch(albRequestOf(event)));
  }
  if (
    typeof event === "object" &&
    event !== null &&
    "step" in event &&
    "state" in event
  ) {
    if (!deployed.steps) throw new Error("this function serves no steps role");
    return handleStepEvent(deployed.steps, event);
  }
  throw new Error("not an HTTP API, ALB or step event");
}

export async function handler(event: unknown): Promise<unknown> {
  runtime ??= deployedRuntime(process.env).catch((error: unknown) => {
    // A failed start is retried on the next invocation rather than cached.
    runtime = undefined;
    throw error;
  });
  return dispatch(await runtime, event);
}
