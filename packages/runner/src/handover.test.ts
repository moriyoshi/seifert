import { describe, expect, it } from "vitest";
import { baseSession } from "./aws-session.js";
import {
  BASE_CREDENTIALS_FILE_ENV,
  exposedEnvirons,
  HandOverError,
  handOver,
  needsHandOver,
  takeOver,
} from "./handover.js";

const lambda = {
  AWS_LAMBDA_RUNTIME_API: "127.0.0.1:9001",
  AWS_ACCESS_KEY_ID: "ASIAFAKEFAKEFAKE0001",
  AWS_SECRET_ACCESS_KEY: "fake-secret-access-key-0000000000000000",
  AWS_SESSION_TOKEN: "fake-session-token-0000000000",
  AWS_REGION: "ap-northeast-1",
  SEIFERT_REGION: "ap-northeast-1",
};

/** What ECS Fargate puts in a task's container environment (fake values). */
const ecs = {
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI:
    "/v2/credentials/0f0f0f0f-fake-relative-uri",
  ECS_CONTAINER_METADATA_URI: "http://169.254.170.2/v3/fake-task-0001",
  ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/fake-task-0001",
  ECS_AGENT_URI: "http://169.254.170.2/api/fake-task-0001",
  AWS_EXECUTION_ENV: "AWS_ECS_FARGATE",
  AWS_REGION: "ap-northeast-1",
  AWS_DEFAULT_REGION: "ap-northeast-1",
  SEIFERT_REGION: "ap-northeast-1",
  SEIFERT_JOB_ID: "job-1",
};

/** Run both stages with in-memory files; returns what was exec'd and what the new image took. */
function roundTrip(environment: Record<string, string>) {
  const files = new Map<string, { data: string; mode: number }>();
  let exec: { file: string; args: string[]; env: Record<string, string> } = {
    file: "",
    args: [],
    env: {},
  };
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
  const removed: string[] = [];
  const taken = takeOver(exec.env, {
    readFile: (p) => files.get(p)?.data ?? "",
    unlink: (p) => removed.push(p),
    rmdir: (p) => removed.push(p),
  });
  return { files, exec, path, removed, taken };
}

describe("the base credentials' handover", () => {
  it("as PID 1, re-executes through the init program with the scrubbed environment", () => {
    let exec: { file: string; args: string[]; env: Record<string, string> } = {
      file: "",
      args: [],
      env: {},
    };
    expect(() =>
      handOver(
        {
          AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc",
          SEIFERT_JOB_ID: "job-1",
        },
        {
          mkdtemp: (prefix) => `${prefix}abc123`,
          writeFile: () => {},
          execve: (file, args, env) => {
            exec = { file, args, env };
            throw new Error("exec");
          },
          execPath: "/nodejs/bin/node",
          args: ["/opt/seifert/runner.mjs"],
          tmp: "/tmp",
          init: "/opt/seifert/bin/tini",
        },
      ),
    ).toThrow("exec");
    expect(exec.file).toBe("/opt/seifert/bin/tini");
    expect(exec.args).toEqual([
      "/opt/seifert/bin/tini",
      "--",
      "/nodejs/bin/node",
      "/opt/seifert/runner.mjs",
    ]);
    expect(exec.env).not.toHaveProperty(
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    );
    expect(exec.env.SEIFERT_BASE_CREDENTIALS_FILE).toBe(
      "/tmp/seifert-base-abc123/credentials.json",
    );
  });

  it("Lambda: writes the keys to a 0600 file and re-executes without them", () => {
    expect(needsHandOver(lambda, true)).toBe(true);
    const { files, exec, path, removed, taken } = roundTrip(lambda);
    expect(files.get(path)?.mode).toBe(0o600);
    expect(JSON.parse(files.get(path)?.data ?? "")).toEqual({
      handed: {
        AWS_ACCESS_KEY_ID: lambda.AWS_ACCESS_KEY_ID,
        AWS_SECRET_ACCESS_KEY: lambda.AWS_SECRET_ACCESS_KEY,
        AWS_SESSION_TOKEN: lambda.AWS_SESSION_TOKEN,
      },
      dropped: {},
    });
    expect(exec.file).toBe("/nodejs/bin/node");
    expect(exec.args).toEqual(["/nodejs/bin/node", "/opt/seifert/runner.mjs"]);
    expect(exec.env).toEqual({
      AWS_LAMBDA_RUNTIME_API: "127.0.0.1:9001",
      AWS_REGION: "ap-northeast-1",
      SEIFERT_REGION: "ap-northeast-1",
      [BASE_CREDENTIALS_FILE_ENV]: path,
    });
    expect(needsHandOver(exec.env, true)).toBe(false);
    expect(taken.handed.AWS_SECRET_ACCESS_KEY).toBe(
      lambda.AWS_SECRET_ACCESS_KEY,
    );
    expect(removed).toEqual([path, "/tmp/seifert-base-abc123"]);
    expect(taken.environment[BASE_CREDENTIALS_FILE_ENV]).toBeUndefined();
  });

  it("ECS: hands the container credentials URI over, drops the metadata endpoints, checks both", () => {
    expect(needsHandOver(ecs)).toBe(true);
    // executor-local's container has none of them: no handover.
    expect(needsHandOver({ SEIFERT_BACKEND: "local", PATH: "/bin" })).toBe(
      false,
    );
    const { exec, path, taken } = roundTrip(ecs);
    expect(exec.env).toEqual({
      AWS_EXECUTION_ENV: "AWS_ECS_FARGATE",
      AWS_REGION: "ap-northeast-1",
      AWS_DEFAULT_REGION: "ap-northeast-1",
      SEIFERT_REGION: "ap-northeast-1",
      SEIFERT_JOB_ID: "job-1",
      [BASE_CREDENTIALS_FILE_ENV]: path,
    });
    expect(needsHandOver(exec.env)).toBe(false);
    expect(taken.handed).toEqual({
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI:
        ecs.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI,
    });
    expect([...taken.secrets].sort()).toEqual(
      [
        ecs.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI,
        ecs.ECS_CONTAINER_METADATA_URI,
        ecs.ECS_CONTAINER_METADATA_URI_V4,
        ecs.ECS_AGENT_URI,
      ].sort(),
    );
    expect(taken.environment).toEqual({
      AWS_EXECUTION_ENV: "AWS_ECS_FARGATE",
      AWS_REGION: "ap-northeast-1",
      AWS_DEFAULT_REGION: "ap-northeast-1",
      SEIFERT_REGION: "ap-northeast-1",
      SEIFERT_JOB_ID: "job-1",
    });
  });

  it("ECS: the URI kept in memory serves every refresh of the base credentials", async () => {
    const { taken } = roundTrip({
      ...ecs,
      AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:51679/creds",
      AWS_CONTAINER_AUTHORIZATION_TOKEN: "fake-authorization-token",
    });
    const requests: { url: string; authorization: string | null }[] = [];
    const session = baseSession(
      taken.handed,
      "ap-northeast-1",
      async (input, init) => {
        requests.push({
          url: String(input),
          authorization: new Headers(init?.headers).get("authorization"),
        });
        // Task role credentials close to their expiry: every call fetches again.
        return Response.json({
          AccessKeyId: `ASIAFAKETASKROLE000${requests.length}`,
          SecretAccessKey: "fake",
          Token: "fake",
          Expiration: new Date(Date.now() + 60_000).toISOString(),
        });
      },
    );
    expect((await session.credentials()).accessKeyId).toBe(
      "ASIAFAKETASKROLE0001",
    );
    expect((await session.credentials()).accessKeyId).toBe(
      "ASIAFAKETASKROLE0002",
    );
    expect(requests).toEqual([
      {
        url: "http://127.0.0.1:51679/creds",
        authorization: "fake-authorization-token",
      },
      {
        url: "http://127.0.0.1:51679/creds",
        authorization: "fake-authorization-token",
      },
    ]);
    // The relative URI alone (what ECS sets) is fetched from the task's agent address.
    const relative = roundTrip(ecs).taken.handed;
    const urls: string[] = [];
    await baseSession(relative, "ap-northeast-1", async (input) => {
      urls.push(String(input));
      return Response.json({
        AccessKeyId: "ASIAFAKETASKROLE0003",
        SecretAccessKey: "fake",
        Token: "fake",
      });
    }).credentials();
    expect(urls).toEqual([
      `http://169.254.170.2${ecs.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}`,
    ]);
  });

  it("refuses no credentials, token files, a malformed file name or content, and values that survived", () => {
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
      HandOverError,
    );
    expect(() =>
      handOver({ ECS_CONTAINER_METADATA_URI_V4: "http://x/v4/y" }, deps),
    ).toThrow(/no base credentials/);
    expect(() =>
      handOver(
        {
          AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1/x",
          AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/var/run/token",
        },
        deps,
      ),
    ).toThrow(/AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE is not supported/);
    const read = (text: string) => ({
      readFile: () => text,
      unlink: () => undefined,
      rmdir: () => undefined,
    });
    const file = "/tmp/seifert-base-a/credentials.json";
    expect(() =>
      takeOver({ [BASE_CREDENTIALS_FILE_ENV]: "/etc/passwd" }, read("{}")),
    ).toThrow(/malformed/);
    for (const name of [
      "AWS_SECRET_ACCESS_KEY",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "ECS_CONTAINER_METADATA_URI_V4",
    ])
      expect(() =>
        takeOver(
          { [BASE_CREDENTIALS_FILE_ENV]: file, [name]: "x" },
          read("{}"),
        ),
      ).toThrow(/survived/);
    for (const text of [
      "{}",
      "not json",
      '{"handed":{},"dropped":{}}',
      '{"handed":{"PATH":"/bin"},"dropped":{}}',
      '{"handed":{"AWS_ACCESS_KEY_ID":1},"dropped":{}}',
      '{"handed":{"AWS_ACCESS_KEY_ID":"a"},"dropped":{"HOME":"/"}}',
      '{"handed":{"AWS_ACCESS_KEY_ID":"a"},"dropped":{},"x":1}',
      '{"handed":"a","dropped":"b"}',
    ])
      expect(
        () => takeOver({ [BASE_CREDENTIALS_FILE_ENV]: file }, read(text)),
        text,
      ).toThrow(/malformed/);
    // The file is removed even when it cannot be parsed.
    const removed: string[] = [];
    expect(() =>
      takeOver(
        { [BASE_CREDENTIALS_FILE_ENV]: file },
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
    // An init process (ECS's initProcessEnabled) that kept the relative URI.
    expect(
      exposedEnvirons([ecs.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI], {
        list: () => ["1", "7"],
        environ: (pid) =>
          pid === "1"
            ? `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=${ecs.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}\0`
            : "PATH=/bin\0",
      }),
    ).toEqual(["1"]);
  });

  it("fails closed without /proc or without a single readable environ", () => {
    expect(() =>
      exposedEnvirons([secret], {
        list: () => {
          throw new Error("ENOENT");
        },
        environ: () => null,
      }),
    ).toThrow(HandOverError);
    expect(() =>
      exposedEnvirons([secret], { list: () => ["1"], environ: () => null }),
    ).toThrow(/cannot be made/);
    expect(() =>
      exposedEnvirons(["short"], { list: () => ["1"], environ: () => "" }),
    ).toThrow(/no secrets/);
  });
});
