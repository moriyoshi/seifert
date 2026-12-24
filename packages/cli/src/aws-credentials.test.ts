import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseIni, resolveAwsCredentials } from "./aws-credentials.js";

const HOME = "/home/alice";
const files = (entries: Record<string, string>) => async (path: string) => {
  if (Object.hasOwn(entries, path)) return entries[path] as string;
  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
};
const NOW = Date.parse("2026-12-25T00:00:00Z");

describe("the AWS credential chain", () => {
  it("parses shared config files", () => {
    const ini = parseIni(
      "[default]\nregion = us-east-1\n# c\n[profile  x]\nsso_session = s\n",
    );
    expect(ini.get("default")?.get("region")).toBe("us-east-1");
    expect(ini.get("profile x")?.get("sso_session")).toBe("s");
  });

  it("reads Identity Center role credentials through the cached sign-in", async () => {
    const cache = `${HOME}/.aws/sso/cache/${createHash("sha1").update("corp").digest("hex")}.json`;
    const requests: { url: string; token: string | null }[] = [];
    const resolved = await resolveAwsCredentials({
      environment: { AWS_PROFILE: "prod" },
      home: HOME,
      now: () => NOW,
      readFile: files({
        [`${HOME}/.aws/config`]: [
          "[profile prod]",
          "sso_session = corp",
          "sso_account_id = 111111111111",
          "sso_role_name = Deployer",
          "[sso-session corp]",
          "sso_start_url = https://corp.awsapps.com/start",
          "sso_region = ap-northeast-1",
        ].join("\n"),
        [cache]: JSON.stringify({
          accessToken: "bearer",
          expiresAt: "2026-12-25T08:00:00Z",
        }),
      }),
      fetch: (async (url: URL | string, init?: RequestInit) => {
        requests.push({
          url: String(url),
          token: new Headers(init?.headers).get("x-amz-sso_bearer_token"),
        });
        return new Response(
          JSON.stringify({
            roleCredentials: {
              accessKeyId: "ASIAEXAMPLEEXAMPLE00",
              secretAccessKey: "s".repeat(40),
              sessionToken: "t".repeat(100),
              expiration: NOW + 3_600_000,
            },
          }),
        );
      }) as typeof fetch,
    });
    expect(requests).toEqual([
      {
        url: "https://portal.sso.ap-northeast-1.amazonaws.com/federation/credentials?account_id=111111111111&role_name=Deployer",
        token: "bearer",
      },
    ]);
    expect(resolved).toEqual({
      source: "sso:prod",
      credentials: {
        accessKeyId: "ASIAEXAMPLEEXAMPLE00",
        secretAccessKey: "s".repeat(40),
        sessionToken: "t".repeat(100),
        expiration: "2026-12-25T01:00:00.000Z",
      },
    });
  });

  it("asks for a fresh sign-in when the cache is missing or expired", async () => {
    const config = {
      [`${HOME}/.aws/config`]:
        "[default]\nsso_start_url = https://x/start\nsso_region = us-east-1\nsso_account_id = 1\nsso_role_name = r\n",
    };
    await expect(
      resolveAwsCredentials({
        environment: {},
        home: HOME,
        readFile: files(config),
      }),
    ).rejects.toThrow(/aws sso login/);
  });

  it("runs credential_process and refuses output without an expiry", async () => {
    const config = {
      [`${HOME}/.aws/config`]: "[profile p]\ncredential_process = helper\n",
    };
    const output = (extra: Record<string, unknown>) =>
      JSON.stringify({
        Version: 1,
        AccessKeyId: "ASIAEXAMPLEEXAMPLE00",
        SecretAccessKey: "s".repeat(40),
        SessionToken: "t".repeat(100),
        ...extra,
      });
    const ran: string[] = [];
    const resolved = await resolveAwsCredentials({
      environment: {},
      profile: "p",
      home: HOME,
      readFile: files(config),
      runProcess: async (command) => {
        ran.push(command);
        return output({ Expiration: "2026-12-25T01:00:00Z" });
      },
    });
    expect(ran).toEqual(["helper"]);
    expect(resolved.source).toBe("process:p");
    await expect(
      resolveAwsCredentials({
        environment: {},
        profile: "p",
        home: HOME,
        readFile: files(config),
        runProcess: async () => output({}),
      }),
    ).rejects.toThrow(/expiry/);
  });

  it("refuses static keys and role_arn profiles", async () => {
    await expect(
      resolveAwsCredentials({
        environment: {},
        home: HOME,
        readFile: files({
          [`${HOME}/.aws/credentials`]:
            "[default]\naws_access_key_id = AKIAX\naws_secret_access_key = y\n",
        }),
      }),
    ).rejects.toThrow(/no expiry/);
    await expect(
      resolveAwsCredentials({
        environment: {},
        home: HOME,
        readFile: files({
          [`${HOME}/.aws/config`]:
            "[default]\nrole_arn = arn:aws:iam::1:role/x\nsource_profile = base\n",
        }),
      }),
    ).rejects.toThrow(/role_arn/);
  });
});
