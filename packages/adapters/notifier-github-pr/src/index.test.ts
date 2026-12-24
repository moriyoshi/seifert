import { NotifierError, validateDeployment } from "@moriyoshi/seifert-core";
import {
  exampleDeployment,
  runNotifierContract,
  sampleEvent,
} from "@moriyoshi/seifert-testing";
import { beforeAll, describe, expect, it } from "vitest";
import { create, githubPrNotifier, statusOf } from "./index.js";

let pem: string;
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  let binary = "";
  for (const byte of pkcs8) binary += String.fromCharCode(byte);
  pem = `-----BEGIN PRIVATE KEY-----\n${(btoa(binary).match(/.{1,64}/g) ?? []).join("\n")}\n-----END PRIVATE KEY-----\n`;
});

/** A fake GitHub API: installation tokens and commit statuses. */
function fakeGithub(options: { grant?: Record<string, string> } = {}) {
  const statuses: {
    path: string;
    body: Record<string, unknown>;
    id: string | null;
    type: string | null;
  }[] = [];
  const tokenRequests: Record<string, unknown>[] = [];
  let fail = false;
  const fetchImpl = (async (url: URL | string, init: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const headers = new Headers(init.headers);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (path === "/app/installations/7/access_tokens") {
      tokenRequests.push(body);
      return Response.json(
        {
          token: "ghs_notifier_token_0123456789",
          expires_at: "2099-01-01T00:00:00Z",
          permissions: options.grant ?? { statuses: "write", metadata: "read" },
        },
        { status: 201 },
      );
    }
    if (headers.get("authorization") !== "Bearer ghs_notifier_token_0123456789")
      return new Response("{}", { status: 401 });
    if (fail) {
      fail = false;
      return new Response("{}", { status: 502 });
    }
    statuses.push({
      path,
      body,
      id: headers.get("x-seifert-event-id"),
      type: headers.get("x-seifert-event-type"),
    });
    return Response.json({ id: statuses.length }, { status: 201 });
  }) as typeof fetch;
  return {
    statuses,
    tokenRequests,
    fetch: fetchImpl,
    failNext: () => {
      fail = true;
    },
  };
}

function notifier(github: ReturnType<typeof fakeGithub>, targetUrl?: string) {
  return create(
    {
      appId: 1,
      installationId: 7,
      privateKeySecret:
        "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:k",
      ...(targetUrl ? { targetUrl } : {}),
    },
    { secretSource: { read: async () => pem }, fetch: github.fetch },
  );
}

runNotifierContract("notifier-github-pr", () => {
  const github = fakeGithub();
  return {
    notifier: notifier(github),
    received: async () =>
      github.statuses.map((s) => ({ id: s.id ?? "", type: s.type ?? "" })),
    failNext: github.failNext,
  };
});

describe("notifier-github-pr", () => {
  it("posts a commit status on the pinned commit with a token for that repository only", async () => {
    const github = fakeGithub();
    await notifier(github, "https://seifert.example/jobs/{jobId}").deliver(
      sampleEvent(),
    );
    expect(github.tokenRequests).toEqual([
      { repository_ids: [42], permissions: { statuses: "write" } },
    ]);
    expect(github.statuses[0]).toMatchObject({
      path: `/repos/org/infra/statuses/${"a".repeat(40)}`,
      body: {
        state: "pending",
        context: "seifert/net/approval",
        description: "awaiting approval: owners (platform)",
        target_url: "https://seifert.example/jobs/job-1",
      },
    });
  });

  it("refuses a token GitHub granted more than statuses: write", async () => {
    const github = fakeGithub({
      grant: { statuses: "write", contents: "write" },
    });
    const error = await notifier(github)
      .deliver(sampleEvent())
      .catch((e) => e);
    expect(error).toBeInstanceOf(NotifierError);
    expect(github.statuses).toEqual([]);
  });

  it("skips events of jobs without a GitHub source and maps outcomes to states", async () => {
    const github = fakeGithub();
    await notifier(github).deliver(
      sampleEvent({ source: { kind: "s3", type: "archives" } }),
    );
    expect(github.statuses).toEqual([]);
    expect(
      statusOf(sampleEvent({ type: "gate.rejected" }), "seifert").state,
    ).toBe("failure");
    expect(
      statusOf(
        sampleEvent({
          type: "job.finished",
          kind: "apply",
          status: "SUCCEEDED",
        }),
        "seifert",
      ),
    ).toMatchObject({ state: "success", context: "seifert/net/apply" });
  });

  it("validates in the example deployment", () => {
    const deployment = exampleDeployment();
    deployment.notifier = githubPrNotifier({ appId: 1, installationId: 7 });
    expect(validateDeployment(deployment)).toEqual([]);
  });
});
