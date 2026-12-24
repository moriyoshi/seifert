import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The loopback credentials endpoint (ARCHITECTURE.md, "Runner"). It implements the container
 * credentials protocol the AWS SDKs read through `AWS_CONTAINER_CREDENTIALS_FULL_URI` and
 * `AWS_CONTAINER_AUTHORIZATION_TOKEN`: a `GET` with the token as the `Authorization` header returns
 * `{ AccessKeyId, SecretAccessKey, Token, Expiration }`. It listens on 127.0.0.1 on a random port
 * with a random token, so the URL and token that configuration can read from its environment are
 * useless outside the sandbox.
 *
 * Credentials come from an injected provider (the plan or target role session) for a stack without
 * credential slots; a stack with slots gets per-slot IMDS endpoints instead (`imds-endpoint.ts`).
 */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration: Date;
}

export interface CredentialProvider {
  /** Current credentials; called on every request, so it should cache. */
  credentials(): Promise<AwsCredentials>;
}

export interface CredentialsEndpoint {
  readonly fullUri: string;
  readonly token: string;
  close(): Promise<void>;
}

export interface CredentialsEndpointOptions {
  provider: CredentialProvider;
  /** Called with every set of credentials before it is served (register them with the scanner). */
  onServe?: (credentials: AwsCredentials) => void;
  now?: () => number;
}

const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest();

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  response.end(text);
}

export async function startCredentialsEndpoint(
  options: CredentialsEndpointOptions,
): Promise<CredentialsEndpoint> {
  const now = options.now ?? Date.now;
  const token = randomBytes(32).toString("base64url");
  const expected = digest(token);
  const path = `/credentials/${randomBytes(16).toString("hex")}`;
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const header = request.headers.authorization;
    if (
      typeof header !== "string" ||
      !timingSafeEqual(digest(header), expected)
    ) {
      send(response, 401, {
        code: "Unauthorized",
        message: "missing or wrong authorization token",
      });
      return;
    }
    if (request.method !== "GET") {
      send(response, 405, { code: "MethodNotAllowed", message: "GET only" });
      return;
    }
    if (request.url !== path) {
      send(response, 404, { code: "NotFound", message: "no such path" });
      return;
    }
    let credentials: AwsCredentials;
    try {
      credentials = await options.provider.credentials();
    } catch {
      send(response, 500, {
        code: "CredentialsUnavailable",
        message: "credentials are not available",
      });
      return;
    }
    if (credentials.expiration.getTime() <= now()) {
      send(response, 500, {
        code: "CredentialsExpired",
        message: "credentials have expired",
      });
      return;
    }
    options.onServe?.(credentials);
    send(response, 200, {
      AccessKeyId: credentials.accessKeyId,
      SecretAccessKey: credentials.secretAccessKey,
      ...(credentials.sessionToken ? { Token: credentials.sessionToken } : {}),
      Expiration: credentials.expiration.toISOString(),
    });
  };
  const server = createServer((request, response) => {
    // No request body is expected; drain whatever comes so the socket is reusable.
    request.resume();
    handle(request, response).catch(() => {
      if (!response.headersSent)
        send(response, 500, {
          code: "InternalError",
          message: "internal error",
        });
      else response.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    fullUri: `http://127.0.0.1:${port}${path}`,
    token,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
