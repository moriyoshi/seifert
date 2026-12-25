import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASE_CREDENTIALS_FILE_ENV,
  exposedEnvirons,
  handOver,
  initError,
  LambdaSetupError,
  needsHandOver,
  pollStopRequests,
  runtimeLoop,
  takeOver,
} from "./lambda.js";

const environment = {
  AWS_LAMBDA_RUNTIME_API: "127.0.0.1:9001",
  AWS_ACCESS_KEY_ID: "ASIAFAKEFAKEFAKE0001",
  AWS_SECRET_ACCESS_KEY: "fake-secret-access-key-0000000000000000",
  AWS_SESSION_TOKEN: "fake-session-token-0000000000",
  AWS_REGION: "ap-northeast-1",
  SEIFERT_REGION: "ap-northeast-1",
};

describe("the base credentials' handover", () => {
  it("writes them to a 0600 file and re-executes without them", () => {
    const files = new Map<string, { data: string; mode: number }>();
    let exec: { file: string; args: string[]; env: Record<string, string> } = {
      file: "",
      args: [],
      env: {},
    };
    expect(needsHandOver(environment)).toBe(true);
    expect(() =>
      handOver(environment, {
        mkdtemp: (prefix) => `${prefix}abc123`,
        writeFile: (path, data, mode) => files.set(path, { data, mode }),
        execve: (file, args, env) => {
          exec = { file, args, env };
          throw new Error("exec");
        },
        execPath: "/nodejs/bin/node",
        args: ["/opt/seifert/runner.mjs"],
        tmp: "/tmp/",
      }),
    ).toThrow("exec");
    const path = "/tmp/seifert-base-abc123/credentials.json";
    expect(files.get(path)?.mode).toBe(0o600);
    expect(JSON.parse(files.get(path)?.data ?? "")).toEqual({
      accessKeyId: environment.AWS_ACCESS_KEY_ID,
      secretAccessKey: environment.AWS_SECRET_ACCESS_KEY,
      sessionToken: environment.AWS_SESSION_TOKEN,
    });
    expect(exec.file).toBe("/nodejs/bin/node");
    expect(exec.args).toEqual(["/nodejs/bin/node", "/opt/seifert/runner.mjs"]);
    expect(exec.env).toEqual({
      AWS_LAMBDA_RUNTIME_API: "127.0.0.1:9001",
      AWS_REGION: "ap-northeast-1",
      SEIFERT_REGION: "ap-northeast-1",
      [BASE_CREDENTIALS_FILE_ENV]: path,
    });
    expect(needsHandOver(exec.env)).toBe(false);

    const removed: string[] = [];
    const taken = takeOver(exec.env, {
      readFile: (p) => files.get(p)?.data ?? "",
      unlink: (p) => removed.push(p),
      rmdir: (p) => removed.push(p),
    });
    expect(taken.credentials.secretAccessKey).toBe(
      environment.AWS_SECRET_ACCESS_KEY,
    );
    expect(removed).toEqual([path, "/tmp/seifert-base-abc123"]);
    expect(taken.environment[BASE_CREDENTIALS_FILE_ENV]).toBeUndefined();
  });

  it("refuses a runtime without credentials, a malformed file name, and credentials that survived", () => {
    const deps = {
      mkdtemp: () => "/tmp/x",
      writeFile: () => undefined,
      execve: (): never => {
        throw new Error("no");
      },
      execPath: "/n",
      args: [],
      tmp: "/tmp",
    };
    expect(() => handOver({ AWS_LAMBDA_RUNTIME_API: "x" }, deps)).toThrow(
      LambdaSetupError,
    );
    const read = {
      readFile: () => "{}",
      unlink: () => undefined,
      rmdir: () => undefined,
    };
    expect(() =>
      takeOver({ [BASE_CREDENTIALS_FILE_ENV]: "/etc/passwd" }, read),
    ).toThrow(/malformed/);
    expect(() =>
      takeOver(
        {
          [BASE_CREDENTIALS_FILE_ENV]: "/tmp/seifert-base-a/credentials.json",
          AWS_SECRET_ACCESS_KEY: "x",
        },
        read,
      ),
    ).toThrow(/survived/);
    // The file is removed even when it cannot be parsed.
    const removed: string[] = [];
    expect(() =>
      takeOver(
        { [BASE_CREDENTIALS_FILE_ENV]: "/tmp/seifert-base-a/credentials.json" },
        {
          readFile: () => "{}",
          unlink: (p) => removed.push(p),
          rmdir: (p) => removed.push(p),
        },
      ),
    ).toThrow(/malformed/);
    expect(removed).toHaveLength(2);
  });
});

describe("the exposure check", () => {
  const secret = "fake-secret-access-key-0000000000000000";
  it("names every readable environ that holds a secret, skipping unreadable ones", () => {
    const environs: Record<string, string | null> = {
      "1": `AWS_SECRET_ACCESS_KEY=${secret}\0PATH=/bin\0`,
      "7": "PATH=/bin\0",
      "9": null,
    };
    expect(
      exposedEnvirons([secret, "short"], {
        list: () => ["1", "7", "9", "self", "cpuinfo"],
        environ: (pid) => environs[pid] ?? null,
      }),
    ).toEqual(["1"]);
    expect(
      exposedEnvirons([secret], {
        list: () => ["7"],
        environ: (pid) => environs[pid] ?? null,
      }),
    ).toEqual([]);
  });

  it("fails closed without /proc or without a single readable environ", () => {
    expect(() =>
      exposedEnvirons([secret], {
        list: () => {
          throw new Error("ENOENT");
        },
        environ: () => null,
      }),
    ).toThrow(LambdaSetupError);
    expect(() =>
      exposedEnvirons([secret], { list: () => ["1"], environ: () => null }),
    ).toThrow(/cannot be made/);
    expect(() =>
      exposedEnvirons(["short"], { list: () => ["1"], environ: () => "" }),
    ).toThrow(/no secrets/);
  });
});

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
