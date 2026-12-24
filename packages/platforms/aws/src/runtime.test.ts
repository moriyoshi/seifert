import { describe, expect, it } from "vitest";
import stacks from "../../../../deployments/aws-example/stacks.json" with {
  type: "json",
};
import { dispatch, requestOf } from "./handler.js";
import { deployedRuntime, parseRuntimeEnvironment } from "./runtime.js";

const registryText = JSON.stringify(stacks);
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function environment(overrides: Record<string, string> = {}) {
  const sha = await sha256(registryText);
  return {
    AWS_REGION: "ap-northeast-1",
    AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
    AWS_SECRET_ACCESS_KEY: "secret",
    SEIFERT_ROLES: "api,steps",
    SEIFERT_DEPLOYMENT: "seifert-example",
    SEIFERT_STORE_TABLE: "seifert-example",
    SEIFERT_VAULT_KEY_ID:
      "arn:aws:kms:ap-northeast-1:111111111111:key/00000000-0000-0000-0000-000000000000",
    SEIFERT_STATE_MACHINE_ARN:
      "arn:aws:states:ap-northeast-1:111111111111:stateMachine:seifert-example-jobs",
    SEIFERT_REGISTRY: `s3://seifert-example-blob/registry/${sha}.json`,
    SEIFERT_REGISTRY_SHA256: sha,
    SEIFERT_SOURCES: JSON.stringify({
      github: {
        adapter: "source-github-app",
        config: {
          appId: 1,
          installationId: 2,
          privateKeySecret:
            "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:k-AbCdEf",
        },
      },
      archives: {
        adapter: "source-s3",
        config: {
          locations: [{ bucket: "example-infra-src", prefix: "stacks/" }],
        },
      },
    }),
    SEIFERT_EXECUTORS: JSON.stringify({
      ecs: {
        adapter: "executor-ecs",
        settings: JSON.stringify({
          cluster:
            "arn:aws:ecs:ap-northeast-1:111111111111:cluster/seifert-example-runner",
          taskDefinition: "seifert-example-runner",
          containerName: "runner",
          subnets: ["subnet-0123456789abcdef0"],
          securityGroups: ["sg-0123456789abcdef0"],
        }),
        maxTimeoutSec: 86400,
      },
    }),
    SEIFERT_ISSUERS: JSON.stringify([
      {
        preset: "github-actions",
        audience: "https://seifert.example.com",
        jwks: {
          keys: [
            {
              kty: "EC",
              crv: "P-256",
              kid: "k1",
              x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
              y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
            },
          ],
        },
        grants: [
          {
            claim: "repository_id",
            value: "1",
            stacks: ["prod-network"],
            scopes: ["plan:create"],
          },
        ],
      },
    ]),
    ...overrides,
  };
}

/** Serves the registry object and fails every other request. */
function fakeAws(body = registryText): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "seifert-example-blob.s3.ap-northeast-1.amazonaws.com")
      return new Response(body, { status: 200 });
    return new Response("{}", { status: 500 });
  }) as typeof fetch;
}

describe("the deployed runtime", () => {
  it("refuses an environment that misses a role's settings, naming the variable", async () => {
    const env = await environment();
    const { SEIFERT_EXECUTORS: _x, ...withoutExecutors } = env;
    expect(() => parseRuntimeEnvironment(withoutExecutors)).toThrow(
      /SEIFERT_EXECUTORS: required by the steps role/,
    );
    expect(() =>
      parseRuntimeEnvironment({ ...env, SEIFERT_ROLES: "api,runner" }),
    ).toThrow(/SEIFERT_ROLES/);
  });

  it("checks the registry object's SHA-256", async () => {
    await expect(
      deployedRuntime(await environment(), { fetch: fakeAws("{}") }),
    ).rejects.toThrow(/has SHA-256/);
  });

  it("gives the workflow its notifier, and refuses an EventBridge notifier without its bus", async () => {
    const notifier = JSON.stringify({
      adapter: "notifier-eventbridge",
      config: {},
    });
    await expect(
      deployedRuntime(await environment({ SEIFERT_NOTIFIER: notifier }), {
        fetch: fakeAws(),
      }),
    ).rejects.toThrow(/SEIFERT_NOTIFIER_EVENT_BUS/);
    const runtime = await deployedRuntime(
      await environment({
        SEIFERT_NOTIFIER: notifier,
        SEIFERT_NOTIFIER_EVENT_BUS:
          "arn:aws:events:ap-northeast-1:111111111111:event-bus/seifert-example-events",
      }),
      { fetch: fakeAws() },
    );
    expect(runtime.steps).toBeDefined();
  });

  it("serves the api over HTTP API events and the steps over step events", async () => {
    const runtime = await deployedRuntime(await environment(), {
      fetch: fakeAws(),
    });
    expect(runtime.roles).toEqual(["api", "steps"]);
    const response = (await dispatch(runtime, {
      version: "2.0",
      rawPath: "/v1/stacks/prod-network/queue",
      headers: {},
      requestContext: { http: { method: "GET" }, domainName: "api.example" },
    })) as { statusCode: number; body: string };
    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body).error.code).toBe("unauthenticated");
    await expect(dispatch(runtime, { hello: 1 })).rejects.toThrow(
      /not an HTTP API event/,
    );
    await expect(
      dispatch(runtime, { step: "nope", state: { jobId: "x" } }),
    ).rejects.toThrow(/not a step event/);
  });

  it("converts HTTP API events into requests", async () => {
    const request = requestOf({
      version: "2.0",
      rawPath: "/v1/jobs/j1/cancel",
      rawQueryString: "a=1",
      headers: {
        authorization: "Bearer x",
        "content-type": "application/json",
      },
      body: btoa('{"reason":"r"}'),
      isBase64Encoded: true,
      requestContext: { http: { method: "POST" }, domainName: "api.example" },
    });
    expect(request.url).toBe("https://api.example/v1/jobs/j1/cancel?a=1");
    expect(request.headers.get("authorization")).toBe("Bearer x");
    expect(await request.json()).toEqual({ reason: "r" });
  });
});
