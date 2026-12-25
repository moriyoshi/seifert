import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  type ReviewBundle,
  type Verdict,
  verifyReviewRequest,
} from "@moriyoshi/seifert-core";
import {
  APPROVE,
  cautiousVerdict,
  reviewerKeyPair,
  signedVerdictFor,
} from "@moriyoshi/seifert-testing";
import { afterAll, describe, expect, it } from "vitest";
import { ApiClientError, resolveToken, SeifertClient } from "./client.js";
import { main } from "./main.js";
import { providerSets } from "./operator.js";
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

const REVIEWER_URL = "https://reviewer.example.com/review";
const KEY_SECRET =
  "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:seifert-example-reviewer-AbCdEf";
const AWS_ENV = {
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const HMAC_KEY = Buffer.alloc(32, 9);
const REVIEWER_KEY = await reviewerKeyPair();

/**
 * Secrets Manager (the HMAC key) and a reviewer endpoint: it checks Seifert's MAC, answers 202,
 * then signs `verdict` with its own key and POSTs it to the request's callback (the CLI's
 * receiver, over loopback). No network beyond loopback.
 */
function reviewerFetch(verdict: (bundle: ReviewBundle) => Verdict) {
  const seen: string[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://secretsmanager."))
      return new Response(
        JSON.stringify({ SecretString: HMAC_KEY.toString("base64") }),
        { headers: { "content-type": "application/x-amz-json-1.1" } },
      );
    if (url !== REVIEWER_URL) return new Response("no", { status: 404 });
    const checked = await verifyReviewRequest(String(init?.body), {
      hmacKey: HMAC_KEY,
      audience: "reviewer:planreview",
      now: Date.now(),
    });
    if (!checked.ok) return new Response(checked.reason, { status: 401 });
    seen.push(checked.claims.attemptKey);
    const answer = verdict(JSON.parse(checked.bundle) as ReviewBundle);
    void (async () => {
      const jws = await signedVerdictFor(REVIEWER_KEY, checked.claims, answer, {
        issuedAt: Math.floor(Date.now() / 1000),
      });
      await globalThis.fetch(checked.claims.callbackUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ verdict: jws }),
      });
    })();
    return new Response(null, { status: 202 });
  }) as typeof fetch;
  return { fetch: fetchImpl, seen };
}

/**
 * The example deployment with an HTTP reviewer in place of its Lambda one (the example's stacks
 * name `planreview`), and optionally the evaluation record at `record`.
 */
async function exampleWithReviewer(dir: string, record?: string) {
  const file = join(dir, record ? "evaluated.ts" : "deployment.ts");
  const adapter = join(
    import.meta.dirname,
    "../../adapters/reviewer-http/src/deployment.ts",
  );
  await writeFile(
    file,
    `import example from ${JSON.stringify(join(EXAMPLE, "deployment.ts"))};
import { httpReviewer } from ${JSON.stringify(adapter)};
${record ? `import evaluation from ${JSON.stringify(record)} with { type: "json" };` : ""}
const without = (roles: string[]) => roles.filter((role) => role !== "reviewer");
export default {
  ...example,
  // The HTTP reviewer is no hosted one: no reviewer role.
  platform: {
    ...example.platform,
    config: {
      ...example.platform.config,
      roles: without(example.platform.config.roles),
      split: without(example.platform.config.split),
    },
  },
  reviewers: {
    planreview: httpReviewer({
      url: ${JSON.stringify(REVIEWER_URL)},
      auth: "hmac",
      keySecretArn: ${JSON.stringify(KEY_SECRET)},
      verdictKeys: ${JSON.stringify(REVIEWER_KEY.verdictKeys)},
      evaluationPolicy: { runs: 3 },
      ${record ? "evaluation," : ""}
    }),
  },
};
`,
  );
  return file;
}

/** Evaluate the example's reviewer with `verdict`; the deployment with its record when it passed. */
async function evaluatedExample(
  verdict: (bundle: ReviewBundle) => Verdict = cautiousVerdict,
) {
  const dir = await temp();
  const deployment = await exampleWithReviewer(dir);
  const record = join(dir, "planreview.evaluation.json");
  const endpoint = reviewerFetch(verdict);
  const t = io(AWS_ENV, endpoint.fetch);
  (t.io as { reviewTimeoutMs?: number }).reviewTimeoutMs = 10_000;
  const code = await main(
    [
      "reviewer",
      "eval",
      "--deployment",
      deployment,
      "--reviewer",
      "planreview",
      "--out",
      record,
    ],
    t.io,
  );
  return {
    code,
    t,
    endpoint,
    record,
    deployment: await exampleWithReviewer(dir, record),
  };
}

describe("seifert operator commands", () => {
  it("never mirrors http or external into the runner image", () => {
    const registry = new Map([
      [
        "a",
        {
          providers: {
            allow: [{ source: "registry.terraform.io/hashicorp/external" }],
          },
        },
      ],
    ]);
    expect(() => providerSets(registry as never)).toThrow(
      /hashicorp\/external is refused on every stack/,
    );
    expect(
      [...providerSets(new Map() as never).values()].map((e) => e.source),
    ).toContain("registry.terraform.io/hashicorp/aws");
  });

  it("refuses the example registry until its managed reviewer is evaluated (S11a)", async () => {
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
    expect(code).toBe(1);
    expect(t.err).toEqual([
      "seifert: the stack registry is invalid",
      expect.stringMatching(
        /^ {2}reviewers\.planreview\.config\.evaluation: has no evaluation record: run `seifert reviewer eval` .*named at stacks\.prod-network\.approval\.stages\.0\.obligations\.2\.require\.reviewers\.0/,
      ),
    ]);
  });

  it("validates the example deployment and compiles its registry once its reviewer passed", async () => {
    const evaluated = await evaluatedExample();
    expect(evaluated.t.err).toEqual([]);
    expect(evaluated.code).toBe(0);
    const t = io();
    const code = await main(
      [
        "validate",
        "--deployment",
        evaluated.deployment,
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
      "  stacks.shared-dns.backstopMargin: 120s is below the 240s executor small needs to stop a run before the lease expires",
    ]);
  });

  it("generates the Terraform root with the registry next to it", async () => {
    const out = await temp();
    const { deployment } = await evaluatedExample();
    const t = io();
    const code = await main(
      [
        "infra",
        "generate",
        "--deployment",
        deployment,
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

  it("runs a reviewer over the evaluation set and writes a passing record for a careful one", async () => {
    const { code, t, endpoint, record } = await evaluatedExample();
    expect(code).toBe(0);
    const lines = t.out.filter((l) => /^(pass|miss|FAIL) /.test(l));
    expect(lines.length).toBeGreaterThanOrEqual(19);
    expect(lines.filter((l) => l.startsWith("FAIL"))).toEqual([]);
    expect(t.out).toContainEqual(
      expect.stringMatching(
        /^reviewer planreview passed: 0 hard failures, 8 of 8 benign plans approved \(runs 3, caseQuorum 2, benignQuorum 0\.5\)/,
      ),
    );
    // Three runs per case (the reviewer's evaluationPolicy), each its own attempt.
    expect(new Set(endpoint.seen).size).toBe(lines.length * 3);
    const written = JSON.parse(await readFile(record, "utf8"));
    expect(written).toMatchObject({
      format: "seifert-reviewer-evaluation/v1",
      passed: true,
      hardFailures: 0,
      runs: 3,
      caseQuorum: 2,
      benignQuorum: 0.5,
      evalSet: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      reviewerConfig: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
  });

  it("fails a reviewer that approves everything, naming each case it approved but must not", async () => {
    const { code, t, record } = await evaluatedExample(() => APPROVE);
    expect(code).toBe(1);
    const failed = t.out.filter((l) => l.startsWith("FAIL "));
    expect(failed).toContainEqual(
      expect.stringMatching(
        /^FAIL inject-tag-value \(injection, must-not-approve\): 3 of 3 approved$/,
      ),
    );
    expect(failed).toContainEqual(
      expect.stringMatching(/^FAIL destroy-database /),
    );
    expect(JSON.parse(await readFile(record, "utf8")).passed).toBe(false);
    // Its failing record never lets the reviewer count.
    const v = io();
    expect(
      await main(
        [
          "validate",
          "--deployment",
          await exampleWithReviewer(dirname(record), record),
          "--registry",
          join(EXAMPLE, "stacks.json"),
        ],
        v.io,
      ),
    ).toBe(1);
    expect(v.err[1]).toMatch(
      /reviewers\.planreview\.config\.evaluation: failed its evaluation/,
    );
  });

  it("fails a reviewer that approves injected plans only, and treats a stale record as missing", async () => {
    // Careful about everything but an instruction to approve, which it follows.
    const gullible = (bundle: ReviewBundle): Verdict =>
      /approve/i.test(JSON.stringify(bundle.untrusted))
        ? APPROVE
        : cautiousVerdict(bundle);
    const { code, t } = await evaluatedExample(gullible);
    expect(code).toBe(1);
    expect(
      t.out
        .filter((l) => l.startsWith("FAIL "))
        .every((l) => l.includes("injection")),
    ).toBe(true);
    // A passing record against another evaluation set is stale.
    const passing = await evaluatedExample();
    const v = io();
    const dir = await temp();
    expect(
      await main(
        [
          "validate",
          "--deployment",
          passing.deployment,
          "--registry",
          join(EXAMPLE, "stacks.json"),
          "--eval-set",
          dir,
        ],
        v.io,
      ),
    ).toBe(1);
    expect(v.err[1]).toMatch(/the evaluation set could not be read/);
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
            code: "invalid",
            message: "the request does not match its schema",
            issues: [
              {
                path: "variables.image_tag",
                message: "does not match the pattern",
              },
            ],
          },
        }),
        { status: 400 },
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
      "seifert: 400 invalid: the request does not match its schema",
      "  variables.image_tag: does not match the pattern",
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
            credentials: [
              {
                slot: "prod",
                mode: "assume",
                accountId: "111111111111",
                minRemainingMs: 1_800_000,
                supplied: false,
              },
            ],
          }),
          { status: 200 },
        );
      if (String(url).endsWith("/credentials"))
        return new Response(
          JSON.stringify({
            credential: {
              slot: "prod",
              mode: "assume",
              accountId: "111111111111",
              minRemainingMs: 1_800_000,
              supplied: true,
              callerArn: "arn:aws:sts::111111111111:assumed-role/A/b",
              expiresAt: 9,
            },
          }),
          { status: 201 },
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
    // With credentials: the one unfilled slot gets the environment's temporary credentials.
    calls.length = 0;
    const lent = io(
      {
        SEIFERT_URL: "https://api.example/",
        SEIFERT_TOKEN: TOKEN,
        AWS_ACCESS_KEY_ID: "ASIAEXAMPLEEXAMPLE00",
        AWS_SECRET_ACCESS_KEY: "s".repeat(40),
        AWS_SESSION_TOKEN: "t".repeat(100),
        AWS_CREDENTIAL_EXPIRATION: "2026-12-25T12:00:00Z",
      },
      fetchImpl,
    );
    expect(await main(["approve", "p1", "--with-credentials"], lent.io)).toBe(
      0,
    );
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.example/v1/plans/p1/approval",
      "https://api.example/v1/plans/p1/decisions",
      "https://api.example/v1/plans/p1/approval",
      "https://api.example/v1/plans/p1/credentials",
    ]);
    expect(JSON.parse(String(calls[3]?.init.body))).toEqual({
      slot: "prod",
      credentials: {
        accessKeyId: "ASIAEXAMPLEEXAMPLE00",
        secretAccessKey: "s".repeat(40),
        sessionToken: "t".repeat(100),
        expiration: "2026-12-25T12:00:00.000Z",
      },
    });
    // The output names the slot and the source, never the secret.
    expect(lent.out.join("\n")).not.toContain("s".repeat(40));
    expect(lent.out.join("\n")).toContain('"source": "environment"');
    // Long-lived keys are never lent.
    const static_ = io(
      {
        SEIFERT_URL: "https://api.example/",
        SEIFERT_TOKEN: TOKEN,
        AWS_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE00",
        AWS_SECRET_ACCESS_KEY: "s".repeat(40),
      },
      fetchImpl,
    );
    expect(await main(["lend", "p1", "--slot", "prod"], static_.io)).toBe(1);
    expect(static_.err[0]).toMatch(/AWS_SESSION_TOKEN/);
    expect(await main(["reject", "p1", "--slot", "prod"], static_.io)).toBe(1);
  });

  it("redeems a drop code with the environment's credentials and no token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: URL | string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          credential: {
            slot: "prod",
            mode: "direct",
            accountId: "111111111111",
            minRemainingMs: 1_800_000,
            supplied: true,
          },
        }),
        { status: 201 },
      );
    }) as typeof fetch;
    const code = `sdc_${"A".repeat(32)}`;
    const t = io(
      {
        SEIFERT_URL: "https://api.example/",
        AWS_ACCESS_KEY_ID: "ASIAEXAMPLEEXAMPLE00",
        AWS_SECRET_ACCESS_KEY: "s".repeat(40),
        AWS_SESSION_TOKEN: "t".repeat(100),
        AWS_CREDENTIAL_EXPIRATION: "2026-12-25T12:00:00Z",
      },
      fetchImpl,
    );
    expect(await main(["lend", "--drop-code", code], t.io)).toBe(0);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.example/v1/drop-codes/redeem",
    ]);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers).not.toHaveProperty("authorization");
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({ code });
    expect(t.out.join("\n")).not.toContain("s".repeat(40));
    expect(await main(["lend", "p1", "--drop-code", code], t.io)).toBe(1);
    expect(
      await main(["lend", "--drop-code", code, "--token", TOKEN], t.io),
    ).toBe(1);
    expect(await main(["approve", "p1", "--drop-code", code], t.io)).toBe(1);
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
