import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

/** A request handler over Web `Request` and `Response` (Hono's `app.fetch`). */
export type FetchHandler = (request: Request) => Response | Promise<Response>;

const MAX_BODY_BYTES = 64 * 1024 * 1024;

async function requestOf(
  message: IncomingMessage,
  origin: string,
): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message) {
    size += (chunk as Buffer).byteLength;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(message.headers))
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(", "));
  const method = message.method ?? "GET";
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  return new Request(new URL(message.url ?? "/", origin), {
    method,
    headers,
    ...(body && method !== "GET" && method !== "HEAD" ? { body } : {}),
  });
}

async function send(response: Response, out: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  out.writeHead(response.status, headers);
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.write(value);
    }
  }
  out.end();
}

export interface Served {
  url: string;
  close(): Promise<void>;
}

/** Serve a fetch handler on a loopback address only. */
export async function serve(
  handler: FetchHandler,
  port: number,
): Promise<Served> {
  const host = "127.0.0.1";
  const server: Server = createServer((message, out) => {
    const origin = `http://${host}:${(server.address() as AddressInfo).port}`;
    requestOf(message, origin)
      .then((request) => handler(request))
      .then((response) => send(response, out))
      .catch((error: unknown) => {
        if (!out.headersSent)
          out.writeHead(500, { "content-type": "text/plain" });
        out.end(error instanceof Error ? error.message : "error");
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://${host}:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
