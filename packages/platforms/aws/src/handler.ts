import { handleStepEvent } from "@moriyoshi/seifert-core";
import { type DeployedRuntime, deployedRuntime } from "./runtime.js";

/**
 * The Lambda entry point of every control-plane function (`seifert build` bundles it as
 * `index.handler`). One function may serve api and steps together (`SEIFERT_ROLES`), so the event
 * decides: an API Gateway HTTP API event (payload format 2.0) goes to the api app, a step event
 * (`{ step, state }`, from the state machine) to the workflow. Anything else is refused.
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

let runtime: Promise<DeployedRuntime> | undefined;

/** Dispatch one event to the role it is for. */
export async function dispatch(
  deployed: DeployedRuntime,
  event: unknown,
): Promise<unknown> {
  if (isHttpApiEvent(event)) {
    const app = deployed.api ?? deployed.dashboard;
    if (!app) throw new Error("this function serves no HTTP role");
    return resultOf(await app.fetch(requestOf(event)));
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
  throw new Error("not an HTTP API event or a step event");
}

export async function handler(event: unknown): Promise<unknown> {
  runtime ??= deployedRuntime(process.env).catch((error: unknown) => {
    // A failed start is retried on the next invocation rather than cached.
    runtime = undefined;
    throw error;
  });
  return dispatch(await runtime, event);
}
