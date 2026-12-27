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
    // The example's managed reviewer (S11a), as the platform renders it for steps.
    SEIFERT_REVIEWERS: JSON.stringify({
      planreview: {
        adapter: "reviewer-lambda",
        config: {
          functionArn:
            "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-example-reviewer:live",
          auth: "signature",
          timeoutSec: 3600,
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

  it("asks an emulator for everything when SEIFERT_AWS_ENDPOINT is set, and refuses one that is not an origin", async () => {
    const seen: string[] = [];
    const emulated = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      seen.push(`${url.origin}${url.pathname}`);
      return url.pathname.startsWith("/seifert-example-blob/registry/")
        ? new Response(registryText, { status: 200 })
        : new Response("{}", { status: 500 });
    }) as typeof fetch;
    const runtime = await deployedRuntime(
      await environment({ SEIFERT_AWS_ENDPOINT: "http://127.0.0.1:4599" }),
      { fetch: emulated },
    );
    expect(runtime.steps).toBeDefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(
      /^http:\/\/127\.0\.0\.1:4599\/seifert-example-blob\/registry\//,
    );
    const base = await environment();
    for (const bad of ["http://127.0.0.1:4599/path", "http://u:p@host:1"])
      expect(() =>
        parseRuntimeEnvironment({ ...base, SEIFERT_AWS_ENDPOINT: bad }),
      ).toThrow(/^seifert: refusing to start: SEIFERT_AWS_ENDPOINT: /);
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
      /not an HTTP API, ALB or step event/,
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

describe("the dashboard function (S10)", () => {
  it("serves ALB events only, through the proxy, with the CSP; reads the SPA from its bundle", async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { bundledAssets } = await import("./runtime.js");
    const { albResultOf, albRequestOf } = await import("./handler.js");
    const root = await mkdtemp(join(tmpdir(), "seifert-ui-"));
    try {
      await mkdir(join(root, "assets"));
      await writeFile(join(root, "index.html"), "<!doctype html>");
      await writeFile(join(root, "assets", "a-1.js"), "1");
      const assets = bundledAssets(root);
      expect((await assets.get("index.html"))?.contentType).toMatch(
        /text\/html/,
      );
      expect(await assets.get("assets/a-1.js")).not.toBeNull();
      expect(await assets.get("../secret")).toBeNull();
      const runtime = await deployedRuntime(
        await environment({
          SEIFERT_ROLES: "dashboard",
          SEIFERT_BLOB_BUCKET: "seifert-example-blob",
          SEIFERT_PROXY_AUTH: JSON.stringify({
            preset: "aws-alb",
            signer:
              "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:loadbalancer/app/example/0123456789abcdef",
            canonicalId: { type: "email" },
            recentAuth: { source: "proxy-session" },
            grants: [
              {
                claim: "email",
                value: "a@example.com",
                stacks: ["*all"],
                scopes: ["stack:read"],
              },
            ],
          }),
        }),
        { fetch: fakeAws(), assets },
      );
      const alb = {
        requestContext: {
          elb: { targetGroupArn: "arn:aws:elasticloadbalancing:x" },
        },
        httpMethod: "GET",
        path: "/stacks",
        multiValueQueryStringParameters: { a: ["1%202"] },
        multiValueHeaders: { host: ["seifert.example.com"] },
      };
      expect(albRequestOf(alb).url).toBe(
        "https://seifert.example.com/stacks?a=1%202",
      );
      const result = (await dispatch(runtime, alb)) as Awaited<
        ReturnType<typeof albResultOf>
      >;
      expect(result.statusCode).toBe(401);
      expect(result.multiValueHeaders["content-security-policy"]?.[0]).toMatch(
        /frame-ancestors 'none'/,
      );
      // The dashboard is never behind the HTTP API.
      await expect(
        dispatch(runtime, {
          version: "2.0",
          rawPath: "/",
          requestContext: { http: { method: "GET" } },
        }),
      ).rejects.toThrow(/no api role/);
      const binary = await albResultOf(
        new Response(new Uint8Array([0, 255]), {
          headers: { "content-type": "image/png" },
        }),
      );
      expect(binary).toMatchObject({ isBase64Encoded: true, body: "AP8=" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
