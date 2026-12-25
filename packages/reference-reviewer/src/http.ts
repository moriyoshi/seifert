import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { onLambda } from "./backend.js";
import type { ReferenceReviewer, ReviewResult } from "./review.js";

/**
 * The reference reviewer's HTTP entry, for `reviewer-http` (a local development server, the local
 * evaluation): `POST` a request body, answered `202 Accepted` at once once it verifies (401 when
 * it does not, before any model call); the review runs in the background and its signed verdict
 * goes to the request's callback.
 *
 * Background work is safe here because this is a long-lived Node process, not a function whose
 * host freezes after it answers: the server refuses to start on AWS Lambda. Every review is
 * bounded by its request's deadline (an `AbortController` stops the model call), errors end in an
 * abstention rather than an unhandled rejection, at most `maxConcurrent` reviews run at once
 * (beyond that 503, which Seifert treats as not accepted), and `close()` aborts the running
 * reviews (each still delivers an abstention) and waits for them.
 */
export interface ReviewerServer {
  origin: string;
  /** Resolves when every review started so far has ended. */
  idle(): Promise<ReviewResult[]>;
  close(): Promise<void>;
}

export interface ServeOptions {
  host?: string;
  port?: number;
  maxConcurrent?: number;
  /** Bodies larger than this are refused (1 MiB bundles plus the request). */
  maxBodyBytes?: number;
  environment?: Readonly<Record<string, string | undefined>>;
}

export async function serveReviewer(
  reviewer: ReferenceReviewer,
  options: ServeOptions = {},
): Promise<ReviewerServer> {
  if (onLambda(options.environment ?? process.env))
    throw new Error(
      "the HTTP entry runs reviews after answering, which Lambda does not allow: use the Lambda handler",
    );
  const maxConcurrent = options.maxConcurrent ?? 4;
  const maxBody = options.maxBodyBytes ?? 1_200_000;
  const shutdown = new AbortController();
  const running = new Set<Promise<ReviewResult>>();
  const finished: ReviewResult[] = [];
  const server: Server = createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBody) {
        response.writeHead(413).end();
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => {
      if (size > maxBody || response.headersSent) return;
      if (running.size >= maxConcurrent || shutdown.signal.aborted) {
        response.writeHead(503).end();
        return;
      }
      const body = Buffer.concat(chunks).toString("utf8");
      reviewer.accept(body).then(
        (accepted) => {
          if (!accepted.ok) {
            response.writeHead(401).end();
            return;
          }
          response.writeHead(202).end();
          const review = accepted.run({ signal: shutdown.signal });
          running.add(review);
          void review.then((result) => {
            running.delete(review);
            finished.push(result);
          });
        },
        () => response.writeHead(500).end(),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  const host =
    address.family === "IPv6" ? `[${address.address}]` : address.address;
  return {
    origin: `http://${host}:${address.port}`,
    async idle() {
      while (running.size) await Promise.all([...running]);
      return [...finished];
    },
    async close() {
      shutdown.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([...running]);
    },
  };
}
