import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { slotProfile } from "@moriyoshi/seifert-core";
import type {
  AwsCredentials,
  CredentialProvider,
} from "./credentials-endpoint.js";

/**
 * Per-slot loopback IMDS endpoints (ARCHITECTURE.md, "Runner", "Several credential slots";
 * verified against hashicorp/aws 6.75.0 in S8, `scripts/verify-imds-slots.mjs`). Each slot gets
 * its own server on 127.0.0.1 and a random port that speaks the IMDSv2 protocol the AWS SDK for Go
 * uses: `PUT /latest/api/token` with `X-aws-ec2-metadata-token-ttl-seconds` returns a session token
 * (and the TTL header the SDK requires), and `GET /latest/meta-data/iam/security-credentials/`
 * and `.../<role>` with `X-aws-ec2-metadata-token` return the role name and the credentials. No
 * IMDSv1: a GET without a live token is refused. A request carrying `X-Forwarded-For` is refused,
 * as real IMDS does, so nothing relayed by a proxy is answered.
 *
 * The runner writes a shared config file with one `[profile seifert-slot-<id>]` per slot holding
 * only `ec2_metadata_service_endpoint` (no secrets on disk) and sets `AWS_PROFILE` to the default
 * slot; provider aliases name their slot with `profile`. Configuration can read the file and so
 * the ports, but cannot send the token headers (no `http` provider).
 */

export interface SlotEndpoint {
  slot: string;
  profile: string;
  url: string;
}

export interface SlotEndpoints {
  readonly endpoints: readonly SlotEndpoint[];
  /** The shared config file for `AWS_CONFIG_FILE`. */
  readonly configFile: string;
  /** The default slot's profile, for `AWS_PROFILE`. */
  readonly defaultProfile: string;
  close(): Promise<void>;
}

export interface SlotEndpointsOptions {
  /** The slots in registry order; the first is the default (`AWS_PROFILE`). */
  slots: readonly { id: string; provider: CredentialProvider }[];
  /** Where to write the shared config file (a scratch path, never in the source). */
  configFile: string;
  /** Called with a slot's credentials before they are served (register them with the scanner). */
  onServe?: (slot: string, credentials: AwsCredentials) => void;
  /** Called with every session token issued (a known value for the scanner). */
  onToken?: (token: string) => void;
  now?: () => number;
}

const MAX_TOKEN_TTL_SEC = 21_600;
const MAX_TOKENS = 256;

function send(
  response: ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": "text/plain",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...headers,
  });
  response.end(body);
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

function slotServer(
  slot: string,
  provider: CredentialProvider,
  options: SlotEndpointsOptions,
): Server {
  const now = options.now ?? Date.now;
  const role = slotProfile(slot);
  const tokens = new Map<string, number>();
  const live = (token: unknown) => {
    if (typeof token !== "string") return false;
    const until = tokens.get(token);
    if (until === undefined) return false;
    if (until <= now()) {
      tokens.delete(token);
      return false;
    }
    return true;
  };
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.headers["x-forwarded-for"] !== undefined) {
      send(response, 403, "Forbidden");
      return;
    }
    const url = request.url ?? "";
    if (request.method === "PUT" && url === "/latest/api/token") {
      const ttl = Number(
        request.headers["x-aws-ec2-metadata-token-ttl-seconds"],
      );
      if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TOKEN_TTL_SEC) {
        send(response, 400, "Bad Request");
        return;
      }
      if (tokens.size >= MAX_TOKENS)
        for (const [key, until] of tokens)
          if (until <= now()) tokens.delete(key);
      if (tokens.size >= MAX_TOKENS) {
        send(response, 429, "Too Many Requests");
        return;
      }
      const token = randomBytes(32).toString("base64url");
      options.onToken?.(token);
      tokens.set(token, now() + ttl * 1000);
      send(response, 200, token, {
        "x-aws-ec2-metadata-token-ttl-seconds": String(ttl),
      });
      return;
    }
    if (request.method !== "GET") {
      send(response, 405, "Method Not Allowed");
      return;
    }
    if (!live(request.headers["x-aws-ec2-metadata-token"])) {
      send(response, 401, "Unauthorized");
      return;
    }
    if (url === "/latest/meta-data/iam/security-credentials/") {
      send(response, 200, role);
      return;
    }
    if (url !== `/latest/meta-data/iam/security-credentials/${role}`) {
      send(response, 404, "Not Found");
      return;
    }
    let credentials: AwsCredentials;
    try {
      credentials = await provider.credentials();
    } catch {
      send(response, 500, "Internal Server Error");
      return;
    }
    if (credentials.expiration.getTime() <= now()) {
      send(response, 500, "Internal Server Error");
      return;
    }
    options.onServe?.(slot, credentials);
    const body = JSON.stringify({
      Code: "Success",
      LastUpdated: new Date(now()).toISOString(),
      Type: "AWS-HMAC",
      AccessKeyId: credentials.accessKeyId,
      SecretAccessKey: credentials.secretAccessKey,
      ...(credentials.sessionToken ? { Token: credentials.sessionToken } : {}),
      Expiration: credentials.expiration.toISOString(),
    });
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
    });
    response.end(body);
  };
  const server = createServer((request, response) => {
    request.resume();
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, "Internal Server Error");
      else response.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  return server;
}

/** The shared config file: one profile per slot, holding only its endpoint. */
export function slotConfigText(endpoints: readonly SlotEndpoint[]): string {
  return endpoints
    .map(
      (e) =>
        `[profile ${e.profile}]\nec2_metadata_service_endpoint = ${e.url}\n`,
    )
    .join("\n");
}

export async function startSlotEndpoints(
  options: SlotEndpointsOptions,
): Promise<SlotEndpoints> {
  if (options.slots.length === 0)
    throw new Error("slot endpoints need at least one slot");
  const servers: Server[] = [];
  const endpoints: SlotEndpoint[] = [];
  const close = () =>
    Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    ).then(() => undefined);
  try {
    for (const { id, provider } of options.slots) {
      const server = slotServer(id, provider, options);
      servers.push(server);
      const port = await listen(server);
      endpoints.push({
        slot: id,
        profile: slotProfile(id),
        url: `http://127.0.0.1:${port}/`,
      });
    }
    await writeFile(options.configFile, slotConfigText(endpoints), {
      mode: 0o600,
    });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    endpoints,
    configFile: options.configFile,
    defaultProfile: (endpoints[0] as SlotEndpoint).profile,
    close,
  };
}
