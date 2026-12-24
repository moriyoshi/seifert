import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { ApiClientError, resolveToken, SeifertClient } from "./client.js";
import { main } from "./main.js";
import { crc32, zip } from "./zip.js";

const EXAMPLE = join(import.meta.dirname, "../../../deployments/aws-example");
const scratch: string[] = [];
afterAll(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
});
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "seifert-cli-test-"));
  scratch.push(dir);
  return dir;
}
function io(
  environment: Record<string, string> = {},
  fetchImpl?: typeof fetch,
) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
      environment,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    },
  };
}
const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln";

describe("seifert operator commands", () => {
  it("validates the example deployment and compiles its registry", async () => {
    const t = io();
    const code = await main(
      [
        "validate",
        "--deployment",
        join(EXAMPLE, "deployment.ts"),
        "--registry",
        join(EXAMPLE, "stacks.json"),
      ],
      t.io,
    );
    expect(t.err).toEqual([]);
    expect(code).toBe(0);
    expect(t.out[0]).toMatch(
      /^deployment seifert-example is valid; registry [0-9a-f]{64} with 2 stacks$/,
    );
  });

  it("refuses an invalid registry, naming each setting", async () => {
    const dir = await temp();
    const file = join(dir, "stacks.json");
    const stacks = JSON.parse(
      await readFile(join(EXAMPLE, "stacks.json"), "utf8"),
    );
    delete stacks["prod-network"].approval;
    stacks["shared-dns"].backstopMargin = "2m";
    await import("node:fs/promises").then((fs) =>
      fs.writeFile(file, JSON.stringify(stacks)),
    );
    const t = io();
    const code = await main(
      [
        "validate",
        "--deployment",
        join(EXAMPLE, "deployment.ts"),
        "--registry",
        file,
      ],
      t.io,
    );
    expect(code).toBe(1);
    expect(t.err).toEqual([
      "seifert: the stack registry is invalid",
      "  stacks.prod-network.approval: is required: none, or an approval policy",
      "  stacks.shared-dns.backstopMargin: 120s is below the 240s executor ecs needs to stop a run before the lease expires",
    ]);
  });

  it("generates the Terraform root with the registry next to it", async () => {
    const out = await temp();
    const t = io();
    const code = await main(
      [
        "infra",
        "generate",
        "--deployment",
        join(EXAMPLE, "deployment.ts"),
        "--registry",
        join(EXAMPLE, "stacks.json"),
        "--out",
        out,
        "--functions",
        join(out, "functions"),
      ],
      t.io,
    );
    expect(t.err).toEqual([]);
    expect(code).toBe(0);
    expect(t.out).toContain("registry.json");
    const main_ = JSON.parse(await readFile(join(out, "main.tf.json"), "utf8"));
    expect(main_.module.platform.registry.file).toBe("registry.json");
    expect(main_.module.platform.functions.api.artifact).toBe(
      "functions/api.zip",
    );
    expect(main_.module.platform.source).toMatch(
      /^(\.\.\/)+.*infra\/modules\/aws\/lambda-app$/,
    );
  });

  it("prints usage for an unknown command", async () => {
    const t = io();
    expect(await main(["frobnicate"], t.io)).toBe(2);
    expect(t.err[0]).toMatch(/^usage:/);
  });
});

describe("zip", () => {
  it("writes a deterministic archive that inflates back", () => {
    const data = new TextEncoder().encode("export const handler = 1;\n");
    const a = zip([{ name: "index.mjs", data }]);
    expect(zip([{ name: "index.mjs", data }])).toEqual(a);
    const view = new DataView(a.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint32(14, true)).toBe(crc32(data));
    const size = view.getUint32(18, true);
    const nameLength = view.getUint16(26, true);
    expect(
      new TextDecoder().decode(
        inflateRawSync(a.subarray(30 + nameLength, 30 + nameLength + size)),
      ),
    ).toBe("export const handler = 1;\n");
    expect(() => zip([{ name: "../x", data }])).toThrow(/refusing/);
  });
});

describe("seifert client commands", () => {
  it("takes the token from a flag, a file or the environment, and refuses anything else", async () => {
    expect(await resolveToken({ token: TOKEN, environment: {} })).toBe(TOKEN);
    expect(
      await resolveToken({ environment: { SEIFERT_TOKEN: ` ${TOKEN}\n` } }),
    ).toBe(TOKEN);
    await expect(resolveToken({ environment: {} })).rejects.toThrow(/no token/);
    await expect(
      resolveToken({ token: "opaque", environment: {} }),
    ).rejects.toThrow(/compact JWS/);
  });

  it("refuses plain http except to loopback", () => {
    expect(
      () => new SeifertClient({ url: "http://api.example", token: TOKEN }),
    ).toThrow(/https/);
    expect(
      () => new SeifertClient({ url: "http://127.0.0.1:8080", token: TOKEN }),
    ).not.toThrow();
  });

  it("submits a plan over the API schema and reports errors with their paths", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: URL | string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          error: {
            code: "unsupported",
            message: "approver-lent credentials are not supported until S8",
            issues: [
              {
                path: "stacks.net.credentials.slots",
                message: "not supported until S8",
              },
            ],
          },
        }),
        { status: 422 },
      );
    }) as typeof fetch;
    const t = io(
      { SEIFERT_URL: "https://api.example/", SEIFERT_TOKEN: TOKEN },
      fetchImpl,
    );
    const code = await main(
      [
        "plan",
        "net",
        "--ref",
        "refs/heads/main",
        "--var",
        'image_tag="v1"',
        "--idempotency-key",
        "k1",
      ],
      t.io,
    );
    expect(code).toBe(1);
    expect(calls[0]?.url).toBe("https://api.example/v1/stacks/net/jobs");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      kind: "plan",
      ref: "refs/heads/main",
      variables: { image_tag: "v1" },
    });
    const headers = calls[0]?.init.headers as
      | Record<string, string>
      | undefined;
    expect(headers?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers?.["idempotency-key"]).toBe("k1");
    expect(t.err).toEqual([
      "seifert: 422 unsupported: approver-lent credentials are not supported until S8",
      "  stacks.net.credentials.slots: not supported until S8",
    ]);
  });

  it("approves the open obligations bound to the hash and fingerprints the API shows", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const job = {
      id: "j1",
      stack: "net",
      kind: "plan",
      phase: "plan",
      status: "AWAITING_APPROVAL",
      version: 5,
      submittedAt: 1,
      updatedAt: 2,
      requester: { canonicalId: "gha:repo/1", issuer: "x", actor: "workload" },
      planId: "p1",
      timeoutMs: 1,
      queueTimeoutMs: 1,
    };
    const obligation = (id: string, met: boolean) => ({
      id,
      stage: "owners",
      applies: true,
      met,
      approvals: [],
      rejections: [],
    });
    const evaluation = {
      state: "pending",
      tier: "standard",
      destructive: false,
      humanRequired: false,
      stages: [
        {
          name: "owners",
          applies: true,
          openedAt: 3,
          met: false,
          acceptEarly: false,
          obligations: [
            obligation("platform", false),
            obligation("security", true),
          ],
        },
      ],
    };
    const fetchImpl = (async (url: URL | string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      if (init.method === "GET")
        return new Response(
          JSON.stringify({
            plan: {
              id: "p1",
              stack: "net",
              jobId: "j1",
              state: "valid",
              current: true,
              sha256: "a".repeat(64),
              fingerprint: "hmac-sha256:00",
              obligationFingerprints: { platform: "hmac-sha256:01" },
            },
            job,
            evaluation,
            decisions: [],
          }),
          { status: 200 },
        );
      return new Response(
        JSON.stringify({
          decision: {
            id: "d1",
            planId: "p1",
            at: 4,
            decision: "approve",
            obligations: ["platform"],
            principal: {
              canonicalId: "email:b@x",
              issuer: "x",
              actor: "human",
            },
          },
          evaluation: { ...evaluation, state: "met" },
        }),
        { status: 201 },
      );
    }) as typeof fetch;
    const t = io(
      { SEIFERT_URL: "https://api.example/", SEIFERT_TOKEN: TOKEN },
      fetchImpl,
    );
    expect(await main(["approve", "p1", "--comment", "lgtm"], t.io)).toBe(0);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.example/v1/plans/p1/approval",
      "https://api.example/v1/plans/p1/decisions",
    ]);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      decision: "approve",
      obligations: ["platform"],
      planSha256: "a".repeat(64),
      fingerprints: { platform: "hmac-sha256:01" },
      comment: "lgtm",
    });
    expect(await main(["withdraw", "p1"], t.io)).toBe(1);
  });

  it("refuses an answer that does not match the schema", async () => {
    const client = new SeifertClient({
      url: "https://api.example",
      token: TOKEN,
      fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch,
    });
    await expect(client.job("j1")).rejects.toBeInstanceOf(ApiClientError);
  });
});
