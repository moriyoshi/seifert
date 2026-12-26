import { describe, expect, it } from "vitest";
import {
  AssumedRoleSession,
  baseSession,
  callerIdentity,
  REFRESH_MARGIN_MS,
  sessionNameOf,
  sourceIdentityOf,
} from "./aws-session.js";
import { backendLockId } from "./backend-lock.js";
import { parseRunnerSettings } from "./settings.js";

const BASE = {
  accessKeyId: "AKIDBASE",
  secretAccessKey: "base-secret",
  expiration: new Date("2099-01-01T00:00:00Z"),
};

/** An offline STS (query API, JSON answers) that records each request's parameters. */
function fakeSts(now: () => number) {
  const calls: {
    params: URLSearchParams;
    authorization: string;
    url: string;
  }[] = [];
  let n = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const params = new URLSearchParams(String(init?.body));
    const headers = new Headers(init?.headers);
    calls.push({
      params,
      authorization: headers.get("authorization") ?? "",
      url: String(input),
    });
    if (params.get("Action") === "AssumeRole") {
      n += 1;
      return Response.json({
        AssumeRoleResponse: {
          AssumeRoleResult: {
            Credentials: {
              AccessKeyId: `ASIAJOB${n}`,
              SecretAccessKey: `secret-${n}`,
              SessionToken: `token-${n}`,
              Expiration: Math.floor(now() / 1000) + 3600,
            },
          },
        },
      });
    }
    if (params.get("Action") === "GetCallerIdentity")
      return Response.json({
        GetCallerIdentityResponse: {
          GetCallerIdentityResult: {
            Account: "111111111111",
            Arn: "arn:aws:sts::111111111111:assumed-role/seifert-plan/seifert-job-1",
          },
        },
      });
    return Response.json(
      { Error: { Code: "InvalidAction" } },
      { status: 400, headers: { "x-amzn-errortype": "InvalidAction" } },
    );
  };
  return { fetch, calls };
}

describe("runner sessions", () => {
  it("assumes the job role with exactly the three session tags, none transitive, and re-assumes before expiry", async () => {
    let t = Date.parse("2026-12-24T00:00:00Z");
    const now = () => t;
    const sts = fakeSts(now);
    const job = new AssumedRoleSession(
      { region: "ap-northeast-1", fetch: sts.fetch, now },
      { credentials: async () => BASE },
      {
        roleArn: "arn:aws:iam::222222222222:role/seifert-runner-job",
        sessionName: sessionNameOf("job-1"),
        tags: {
          "seifert:job": "job-1",
          "seifert:stack": "net",
          "seifert:plan": "plan-1",
        },
      },
    );
    const first = await job.credentials();
    expect(first.accessKeyId).toBe("ASIAJOB1");
    expect(await job.credentials()).toBe(first);
    const params = Object.fromEntries(sts.calls[0]?.params ?? []);
    expect(params).toEqual({
      Version: "2011-06-15",
      Action: "AssumeRole",
      RoleArn: "arn:aws:iam::222222222222:role/seifert-runner-job",
      RoleSessionName: "seifert-job-1",
      DurationSeconds: "3600",
      "Tags.member.1.Key": "seifert:job",
      "Tags.member.1.Value": "job-1",
      "Tags.member.2.Key": "seifert:stack",
      "Tags.member.2.Value": "net",
      "Tags.member.3.Key": "seifert:plan",
      "Tags.member.3.Value": "plan-1",
    });
    expect(sts.calls[0]?.url).toBe("https://sts.ap-northeast-1.amazonaws.com/");
    expect(sts.calls[0]?.authorization).toContain("Credential=AKIDBASE/");
    t += 3600_000 - REFRESH_MARGIN_MS + 1;
    expect((await job.credentials()).accessKeyId).toBe("ASIAJOB2");
    expect(sts.calls).toHaveLength(2);

    // The target session chains from the job session, with SourceIdentity.
    const target = new AssumedRoleSession(
      { region: "us-east-1", fetch: sts.fetch, now },
      job,
      {
        roleArn: "arn:aws:iam::111111111111:role/seifert-plan",
        sessionName: sessionNameOf("job-1"),
        tags: {
          "seifert:job": "job-1",
          "seifert:stack": "net",
          "seifert:plan": "plan-1",
        },
        sourceIdentity: sourceIdentityOf("gha:repo/123"),
      },
    );
    await target.credentials();
    const chained = sts.calls.at(-1);
    expect(chained?.authorization).toContain("Credential=ASIAJOB2/");
    expect(chained?.params.get("SourceIdentity")).toMatch(
      /^gha_repo_123_[0-9a-f]{8}$/,
    );
    expect(chained?.params.has("TransitiveTagKeys.member.1")).toBe(false);
    expect(
      await callerIdentity({ region: "us-east-1", fetch: sts.fetch }, () =>
        target.credentials(),
      ),
    ).toEqual({
      account: "111111111111",
      arn: "arn:aws:sts::111111111111:assumed-role/seifert-plan/seifert-job-1",
    });
  });

  it("names sessions and source identities within STS's rules", () => {
    expect(sourceIdentityOf("email:alice@example.com")).toMatch(
      /^email_alice@example\.com_[0-9a-f]{8}$/,
    );
    expect(sourceIdentityOf("alice@example.com")).toBe("alice@example.com");
    expect(sourceIdentityOf(`gha:${"x".repeat(100)}`).length).toBe(64);
    expect(sourceIdentityOf("a:b")).not.toBe(sourceIdentityOf("a/b"));
    expect(sessionNameOf("x".repeat(80))).toHaveLength(64);
  });

  it("reads the ECS task role through the container credentials endpoint", async () => {
    const seen: string[] = [];
    const session = baseSession(
      { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc" },
      "ap-northeast-1",
      async (input) => {
        seen.push(String(input));
        return Response.json({
          AccessKeyId: "ASIATASK",
          SecretAccessKey: "s",
          Token: "t",
          Expiration: "2099-01-01T00:00:00Z",
        });
      },
    );
    expect((await session.credentials()).accessKeyId).toBe("ASIATASK");
    expect(seen).toEqual(["http://169.254.170.2/v2/credentials/abc"]);
  });
});

describe("runner settings", () => {
  const valid = {
    SEIFERT_JOB_ID: "job-1",
    SEIFERT_STACK: "net",
    SEIFERT_PLAN_ID: "-",
    SEIFERT_JOB_ROLE_ARN: "arn:aws:iam::222222222222:role/seifert-runner-job",
    SEIFERT_REGION: "ap-northeast-1",
    SEIFERT_STORE_TABLE: "seifert",
    SEIFERT_BLOB_BUCKET: "seifert-blobs",
    SEIFERT_VAULT_KEY_ID: "arn:aws:kms:ap-northeast-1:222222222222:key/v",
    SEIFERT_VAULT_MAC_KEY_ID: "arn:aws:kms:ap-northeast-1:222222222222:key/m",
    SEIFERT_SOURCES: JSON.stringify({
      github: {
        adapter: "source-github-app",
        config: { appId: 1, installationId: 2 },
      },
    }),
    PATH: "/usr/bin",
  };
  it("parses the job's values and the image's settings, with defaults", () => {
    const parsed = parseRunnerSettings(valid);
    expect(parsed.ok && parsed.settings).toMatchObject({
      SEIFERT_PLAN_ID: "-",
      SEIFERT_TERRAFORM: "/opt/seifert/bin/terraform",
      SEIFERT_CANCEL_GRACE_SEC: 60,
      SEIFERT_SOURCES: { github: { adapter: "source-github-app" } },
    });
  });
  it("refuses unknown SEIFERT_* settings and out-of-range ones, naming them", () => {
    const parsed = parseRunnerSettings({
      ...valid,
      SEIFERT_GENERATORS: "{}",
      SEIFERT_CANCEL_GRACE_SEC: "110",
      SEIFERT_SOURCES: "{",
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues.map((i) => i.path).sort()).toEqual([
      "SEIFERT_*",
      "SEIFERT_CANCEL_GRACE_SEC",
      "SEIFERT_SOURCES",
    ]);
    expect(parsed.issues.find((i) => i.path === "SEIFERT_*")?.message).toBe(
      "unknown settings SEIFERT_GENERATORS",
    );
    // An emulator's origin only (the opt-in winterbaume test); no path, no credentials.
    expect(
      parseRunnerSettings({
        ...valid,
        SEIFERT_AWS_ENDPOINT: "http://host.docker.internal:4599",
      }).ok,
    ).toBe(true);
    for (const bad of [
      "http://host.docker.internal:4599/path",
      "http://user:pw@127.0.0.1:4599",
      "ftp://127.0.0.1:4599",
    ])
      expect(
        parseRunnerSettings({ ...valid, SEIFERT_AWS_ENDPOINT: bad }).ok,
        bad,
      ).toBe(false);
    expect(parseRunnerSettings({ ...valid, SEIFERT_STACK: "Net" }).ok).toBe(
      false,
    );
  });
  it("takes the standalone backends only with SEIFERT_BACKEND=local, and none of the AWS ones", () => {
    const local = {
      SEIFERT_JOB_ID: "job-1",
      SEIFERT_STACK: "net",
      SEIFERT_PLAN_ID: "-",
      SEIFERT_REGION: "us-east-1",
      SEIFERT_SOURCES: "{}",
      SEIFERT_BACKEND: "local",
      SEIFERT_STORE_PATH: "/state/store.sqlite",
      SEIFERT_BLOB_ROOT: "/state/blob",
      SEIFERT_VAULT_KEY_FILE: "/state/vault.key",
    };
    expect(parseRunnerSettings(local).ok).toBe(true);
    const mixed = parseRunnerSettings({
      ...local,
      SEIFERT_JOB_ROLE_ARN: valid.SEIFERT_JOB_ROLE_ARN,
    });
    expect(mixed.ok ? [] : mixed.issues.map((i) => i.message)).toEqual([
      "unknown settings SEIFERT_JOB_ROLE_ARN",
    ]);
    // Without the switch, the local settings are unknown to the AWS form.
    const { SEIFERT_BACKEND: _backend, ...unswitched } = local;
    expect(parseRunnerSettings(unswitched).ok).toBe(false);
  });
});

describe("backend lock", () => {
  const credentials = async () => BASE;
  it("reads the S3 lock file, then the DynamoDB lock table", async () => {
    const requests: { url: string; target: string | null; body?: string }[] =
      [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push({
        url,
        target: new Headers(init?.headers).get("x-amz-target"),
        ...(init?.body ? { body: String(init.body) } : {}),
      });
      if (url.endsWith(".tflock"))
        return new Response("<Error><Code>NoSuchKey</Code></Error>", {
          status: 404,
        });
      return Response.json({
        Item: {
          LockID: { S: "state/envs/net.tfstate" },
          Info: {
            S: JSON.stringify({
              ID: "6f1c2b7e-1111",
              Operation: "OperationTypeApply",
            }),
          },
        },
      });
    };
    expect(
      await backendLockId(
        {
          type: "s3",
          config: {
            bucket: "state",
            key: "envs/net.tfstate",
            use_lockfile: true,
            dynamodb_table: "locks",
          },
        },
        { credentials, region: "ap-northeast-1", fetch },
      ),
    ).toBe("6f1c2b7e-1111");
    expect(requests[0]?.url).toBe(
      "https://state.s3.ap-northeast-1.amazonaws.com/envs/net.tfstate.tflock",
    );
    expect(requests[1]?.target).toBe("DynamoDB_20120810.GetItem");
    expect(JSON.parse(requests[1]?.body ?? "{}")).toEqual({
      TableName: "locks",
      Key: { LockID: { S: "state/envs/net.tfstate" } },
      ConsistentRead: true,
    });
  });

  it("answers null when nothing is held and refuses backends it cannot read safely", async () => {
    const fetch: typeof globalThis.fetch = async () =>
      new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    const options = { credentials, region: "ap-northeast-1", fetch };
    expect(
      await backendLockId(
        {
          type: "s3",
          config: { bucket: "state", key: "a.tfstate", use_lockfile: true },
        },
        options,
      ),
    ).toBeNull();
    await expect(
      backendLockId({ type: "gcs", config: {} }, options),
    ).rejects.toThrow(/gcs backend is not supported/);
    await expect(
      backendLockId(
        {
          type: "s3",
          config: {
            bucket: "state",
            key: "a",
            endpoints: { s3: "https://evil.example" },
          },
        },
        options,
      ),
    ).rejects.toThrow(/endpoints/);
    await expect(
      backendLockId(
        { type: "s3", config: { bucket: "state", key: "../a" } },
        options,
      ),
    ).rejects.toThrow(/object key/);
  });

  it("reads the lock at the operator's emulator only when every backend endpoint names it", async () => {
    const urls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ ID: "6f1c2b7e-2222" }));
    };
    const emulator = "http://host.docker.internal:4599";
    const options = {
      credentials,
      region: "ap-northeast-1",
      fetch,
      endpoint: emulator,
    };
    const at = (endpoints: Record<string, string>) => ({
      type: "s3",
      config: {
        bucket: "state",
        key: "envs/net.tfstate",
        use_lockfile: true,
        use_path_style: true,
        endpoints,
      },
    });
    expect(await backendLockId(at({ s3: `${emulator}/` }), options)).toBe(
      "6f1c2b7e-2222",
    );
    expect(urls).toEqual([`${emulator}/state/envs/net.tfstate.tflock`]);
    // Another endpoint, even beside the emulator, is still refused, as without one.
    await expect(
      backendLockId(
        at({ s3: emulator, dynamodb: "https://evil.example" }),
        options,
      ),
    ).rejects.toThrow(/endpoints/);
    await expect(
      backendLockId(at({ s3: emulator }), { ...options, endpoint: undefined }),
    ).rejects.toThrow(/endpoints/);
  });
});
