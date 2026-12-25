import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { initError, pollStopRequests, runtimeLoop } from "./lambda.js";

/** A fake Lambda runtime API serving the queued invocations, recording what the runtime posts. */
async function fakeRuntimeApi(
  invocations: { id: string; body: string; deadline?: string }[],
) {
  const posts: {
    path: string;
    headers: Record<string, unknown>;
    body: string;
  }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      if (
        request.method === "GET" &&
        request.url === "/2018-06-01/runtime/invocation/next"
      ) {
        const next = invocations.shift();
        if (!next) {
          response.statusCode = 500;
          response.end();
          return;
        }
        response.setHeader("lambda-runtime-aws-request-id", next.id);
        response.setHeader("lambda-runtime-invocation-id", `inv-${next.id}`);
        response.setHeader(
          "lambda-runtime-deadline-ms",
          next.deadline ?? String(Date.now() + 900_000),
        );
        response.end(next.body);
        return;
      }
      posts.push({ path: request.url ?? "", headers: request.headers, body });
      response.statusCode = 202;
      response.end('{"status":"OK"}');
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return { api: `127.0.0.1:${port}`, posts, close: () => server.close() };
}

describe("the runtime API loop", () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  const payload = {
    jobId: "job-1",
    stack: "prod-network",
    planId: "plan-1",
    phase: "plan",
    runId: "job-1.plan",
  };

  it("serves invocations one at a time and posts each result or error", async () => {
    const runtime = await fakeRuntimeApi([
      { id: "req-1", body: JSON.stringify(payload) },
      { id: "req-2", body: JSON.stringify({ ...payload, extra: 1 }) },
      { id: "req-3", body: JSON.stringify({ ...payload, jobId: "job-3" }) },
      { id: "req-4", body: JSON.stringify(payload), deadline: "soon" },
    ]);
    close = runtime.close;
    const handled: unknown[] = [];
    await runtimeLoop({
      api: runtime.api,
      limit: 4,
      handle: async (invocation) => {
        handled.push(invocation);
        if (invocation.payload.jobId === "job-3")
          throw new Error("the job is not RUNNING");
        return { status: "SUCCEEDED", issues: [] };
      },
    });
    expect(handled).toEqual([
      expect.objectContaining({ requestId: "req-1", payload }),
      expect.objectContaining({ requestId: "req-3" }),
    ]);
    expect(runtime.posts.map((p) => p.path)).toEqual([
      "/2018-06-01/runtime/invocation/req-1/response",
      "/2018-06-01/runtime/invocation/req-2/error",
      "/2018-06-01/runtime/invocation/req-3/error",
      "/2018-06-01/runtime/invocation/req-4/error",
    ]);
    expect(JSON.parse(runtime.posts[0]?.body ?? "")).toEqual({
      status: "SUCCEEDED",
      issues: [],
    });
    expect(runtime.posts[0]?.headers["lambda-runtime-invocation-id"]).toBe(
      "inv-req-1",
    );
    expect(
      runtime.posts[1]?.headers["lambda-runtime-function-error-type"],
    ).toBe("Runtime.InvalidPayload");
    expect(JSON.parse(runtime.posts[2]?.body ?? "")).toEqual({
      errorMessage: "the job is not RUNNING",
      errorType: "Runtime.RunnerError",
      stackTrace: [],
    });
    expect(
      runtime.posts[3]?.headers["lambda-runtime-function-error-type"],
    ).toBe("Runtime.NoDeadline");
  });

  it("reports an initialization error", async () => {
    const runtime = await fakeRuntimeApi([]);
    close = runtime.close;
    await initError(runtime.api, {
      type: "Runtime.CredentialsExposed",
      message: "readable",
    });
    expect(runtime.posts).toEqual([
      expect.objectContaining({
        path: "/2018-06-01/runtime/init/error",
        body: JSON.stringify({
          errorMessage: "readable",
          errorType: "Runtime.CredentialsExposed",
          stackTrace: [],
        }),
      }),
    ]);
  });
});

describe("stop requests", () => {
  it("aborts the run once a stop request appears, and stops polling when the run is done", async () => {
    let polls = 0;
    const controller = new AbortController();
    const done = new AbortController();
    pollStopRequests({
      stopRequested: async () => {
        polls += 1;
        if (polls === 1) throw new Error("throttled");
        return polls >= 3;
      },
      intervalMs: 5,
      controller,
      done: done.signal,
    });
    await new Promise<void>((ok) =>
      controller.signal.addEventListener("abort", () => ok()),
    );
    expect(polls).toBe(3);

    let later = 0;
    const idle = new AbortController();
    const finished = new AbortController();
    pollStopRequests({
      stopRequested: async () => {
        later += 1;
        return false;
      },
      intervalMs: 5,
      controller: idle,
      done: finished.signal,
    });
    finished.abort();
    await new Promise((ok) => setTimeout(ok, 30));
    expect(later).toBe(0);
    expect(idle.signal.aborted).toBe(false);
  });
});
