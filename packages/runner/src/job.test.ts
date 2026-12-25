import { createHash } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractArchive } from "./archive.js";
import { runApplyJob, runPlanJob } from "./job.js";
import type { ApplyJob, RunnerContext } from "./ports.js";
import {
  FIXTURES,
  fakeTerraform,
  fingerprintKey,
  fixtureSource,
  LOCK_FILE,
  memoryArtifacts,
  PINNED,
  planJob,
  STACK,
  scratchDir,
  sourceFrom,
} from "./test-support/harness.js";

const CREDS = {
  accessKeyId: "ASIAQWERTYUIOPASDFGH",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "IQoJb3JpZ2luX2VjEXAMPLESESSION",
  expiration: new Date("2099-01-01T00:00:00Z"),
};

const MODULES = [
  { Key: "", Source: "", Dir: "." },
  { Key: "child", Source: "./child", Dir: "child" },
];

let dir: string;
let terraform: string;
beforeAll(async () => {
  dir = await scratchDir("runner-job");
  terraform = await fakeTerraform(dir);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Setup {
  stage?: string;
  fake?: Record<string, unknown>;
  lockFile?: string | null;
  context?: Partial<RunnerContext>;
}

async function context(setup: Setup = {}) {
  const artifacts = memoryArtifacts();
  const workRoot = join(dir, "work");
  const files: Record<string, string> = {
    ".fake-terraform.json": JSON.stringify({
      plan: join(FIXTURES, "plan-exclusion.json"),
      targeted: join(FIXTURES, "plan-exclusion-targeted.json"),
      modules: MODULES,
      ...setup.fake,
    }),
  };
  if (setup.lockFile !== null)
    files[".terraform.lock.hcl"] = setup.lockFile ?? LOCK_FILE;
  const source = sourceFrom(
    fixtureSource(setup.stage ?? "stage3", files),
    "ghs_0000000000000000000000000000000fixture",
  );
  const ctx: RunnerContext = {
    terraform,
    providerMirror: join(dir, "mirror"),
    workRoot,
    inheritedEnv: {
      ...process.env,
      AWS_ACCESS_KEY_ID: "ASIARUNNEROWNKEY0000",
      AWS_SECRET_ACCESS_KEY: "runner-own-secret",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/runner",
      ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4",
      TF_LOG: "TRACE",
    },
    now: Date.now,
    killGraceMs: 200,
    source,
    fetchPlanFile: async () => {
      throw new Error("not an apply");
    },
    credentials: { credentials: async () => CREDS },
    fingerprintKey: await fingerprintKey(),
    artifacts: artifacts.sink,
    ...setup.context,
  };
  return { ctx, artifacts, fetched: () => source.fetches(), workRoot };
}

const calls = async (log: string) =>
  log
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { args: string[]; env: Record<string, string> },
    );

describe("plan job", () => {
  it("plans, excludes provisioner changes with a targeted re-plan, fingerprints and stores artifacts", async () => {
    const { ctx, artifacts, workRoot } = await context();
    const callLog: string[] = [];
    // Keep the scratch tree long enough to read the fake's call log.
    ctx.progress = () => {};
    const report = await runPlanJob(planJob(), {
      ...ctx,
      artifacts: {
        put: async (name, body, type) => {
          if (name === "plan.bin") {
            const jobs = await readdir(workRoot);
            const data = join(
              workRoot,
              jobs[0] as string,
              "scratch",
              "tfdata",
              "calls.jsonl",
            );
            callLog.push(await readFile(data, "utf8"));
          }
          return artifacts.sink.put(name, body, type);
        },
      },
    });
    expect(report.status).toBe("PLANNED");
    expect(report.issues).toEqual([]);
    expect(report.plan?.exclusion?.targets).toEqual([
      "module.child.terraform_data.unrelated",
      "terraform_data.plain",
      "terraform_data.sensitive",
    ]);
    expect(report.plan?.exclusion?.excluded.map((e) => e.address)).toContain(
      'terraform_data.each["c"]',
    );
    expect(report.warnings.some((w) => w.kind === "targeting")).toBe(true);
    expect(report.warnings.some((w) => w.kind === "source-scan")).toBe(false);
    expect(report.plan?.fingerprint).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect(Object.keys(report.plan?.obligationFingerprints ?? {})).toEqual([
      "platform",
    ]);
    expect(report.plan?.terraformVersion).toBe("1.15.8");
    const bin = artifacts.stored.find((a) => a.name === "plan.bin");
    expect(report.plan?.sha256).toBe(
      createHash("sha256")
        .update(bin?.body ?? new Uint8Array())
        .digest("hex"),
    );
    expect(artifacts.stored.map((a) => a.name)).toEqual([
      "plan.bin",
      "plan.json",
      "terraform.log",
    ]);
    expect(
      JSON.parse(new TextDecoder().decode(bin?.body)).targets,
    ).toHaveLength(3);
    // The scratch tree is gone after the job.
    expect(await readdir(workRoot)).toEqual([]);

    const invocations = await calls(callLog.join(""));
    expect(invocations.map((c) => c.args[0])).toEqual([
      "version",
      "init",
      "version",
      "plan",
      "show",
      "plan",
      "show",
    ]);
    expect(invocations[1]?.args).toEqual([
      "init",
      "-input=false",
      "-no-color",
      "-lockfile=readonly",
    ]);
    const targeted = invocations[5]?.args ?? [];
    expect(targeted.slice(0, 3)).toEqual(["plan", "-input=false", "-no-color"]);
    expect(targeted).toContain("-lock-timeout=60s");
    expect(targeted.filter((a) => a.startsWith("-target="))).toHaveLength(3);
    for (const { env } of invocations) {
      expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI).toBeUndefined();
      expect(env.ECS_CONTAINER_METADATA_URI_V4).toBeUndefined();
      expect(env.TF_LOG).toBeUndefined();
      expect(env.TF_IN_AUTOMATION).toBe("1");
      expect(env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\//,
      );
      expect(env.AWS_REGION).toBe("ap-northeast-1");
    }
  });
  it("serves credentials to Terraform through the loopback endpoint", async () => {
    const { ctx, artifacts } = await context({
      fake: { fetchCredentials: true },
    });
    const report = await runPlanJob(planJob(), ctx);
    expect(report.status).toBe("PLANNED");
    const log = new TextDecoder().decode(
      artifacts.stored.find((a) => a.name === "terraform.log")?.body,
    );
    expect(log).toContain(
      "credentials 200 AccessKeyId,Expiration,SecretAccessKey,Token",
    );
  });
  it("serves each credential slot on its own IMDS endpoint, selected by profile", async () => {
    const slotCreds = (id: string) => ({
      accessKeyId: `ASIASLOT${id.toUpperCase()}000000000000`,
      secretAccessKey: `slot-${id}-secret-${"k".repeat(24)}`,
      sessionToken: `slot-${id}-session-token`,
      expiration: new Date("2099-01-01T00:00:00Z"),
    });
    const identities: string[] = [];
    const slot = (id: string, account: string) => ({
      id,
      provider: { credentials: async () => slotCreds(id) },
      identity: async () => {
        identities.push(id);
        return { account, arn: `arn:aws:sts::${account}:assumed-role/s/${id}` };
      },
    });
    const { ctx, artifacts, workRoot } = await context({
      fake: { fetchSlots: ["seifert-slot-a", "seifert-slot-b"] },
    });
    let env: Record<string, string> | undefined;
    const report = await runPlanJob(
      planJob({
        stack: {
          ...STACK,
          credentials: {
            slots: [
              { id: "a", accountId: "111111111111" },
              { id: "b", accountId: "222222222222" },
            ],
          },
        },
      }),
      {
        ...ctx,
        slots: [slot("b", "222222222222"), slot("a", "111111111111")],
        artifacts: {
          put: async (name, body, type) => {
            if (name === "plan.bin") {
              const jobs = await readdir(workRoot);
              const callsFile = join(
                workRoot,
                jobs[0] as string,
                "scratch",
                "tfdata",
                "calls.jsonl",
              );
              env = (await calls(await readFile(callsFile, "utf8"))).at(
                -1,
              )?.env;
            }
            return artifacts.sink.put(name, body, type);
          },
        },
      },
    );
    expect(report.status).toBe("PLANNED");
    expect(identities.sort()).toEqual(["a", "b"]);
    expect(report.checks.map((c) => c.path)).toEqual(
      expect.arrayContaining([
        "stack.credentials.slots.a.accountId",
        "stack.credentials.slots.b.accountId",
      ]),
    );
    const log = new TextDecoder().decode(
      artifacts.stored.find((a) => a.name === "terraform.log")?.body,
    );
    // Each profile reaches its own slot's credentials; IMDSv1 is refused; the first slot (in
    // registry order) is the default.
    expect(log).toContain(
      "slot seifert-slot-a 200 seifert-slot-a key-length 21 key-char-9 A imdsv1 401",
    );
    expect(log).toContain(
      "slot seifert-slot-b 200 seifert-slot-b key-length 21 key-char-9 B imdsv1 401",
    );
    expect(log).toContain("default profile seifert-slot-a");
    // No container endpoint, no disabled IMDS, no credentials file: the profiles are the only source.
    expect(env?.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBeUndefined();
    expect(env?.AWS_CONTAINER_AUTHORIZATION_TOKEN).toBeUndefined();
    expect(env?.AWS_EC2_METADATA_DISABLED).toBeUndefined();
    expect(env?.AWS_SHARED_CREDENTIALS_FILE).toBe("/dev/null");
    expect(env?.AWS_PROFILE).toBe("seifert-slot-a");
    expect(env?.AWS_CONFIG_FILE).toMatch(/aws-config$/);
  });
  it("redacts every slot's served values", async () => {
    const leaky = {
      id: "b",
      provider: {
        credentials: async () => ({
          accessKeyId: "ASIASLOTB000000000000000",
          secretAccessKey: "slot-b-secret-value-that-must-not-leak",
          sessionToken: "slot-b-session",
          expiration: new Date("2099-01-01T00:00:00Z"),
        }),
      },
    };
    const quiet = {
      id: "a",
      provider: { credentials: async () => CREDS },
    };
    const { ctx, artifacts } = await context({
      fake: {
        fetchSlots: ["seifert-slot-a", "seifert-slot-b"],
        leakSlot: "seifert-slot-b",
      },
    });
    const report = await runPlanJob(
      planJob({
        stack: {
          ...STACK,
          credentials: { slots: [{ id: "a" }, { id: "b" }] },
        },
      }),
      { ...ctx, slots: [quiet, leaky] },
    );
    expect(report.status).toBe("FAILED");
    expect(report.issues[0]?.message).toMatch(/aws-secret-access-key/);
    const log = new TextDecoder().decode(
      artifacts.stored.find((a) => a.name === "terraform.log")?.body,
    );
    expect(log).not.toContain("slot-b-secret-value-that-must-not-leak");
  });
  it("refuses a slot whose session is in another account", async () => {
    const { ctx } = await context();
    const report = await runPlanJob(
      planJob({
        stack: {
          ...STACK,
          credentials: { slots: [{ id: "a", accountId: "111111111111" }] },
        },
      }),
      {
        ...ctx,
        slots: [
          {
            id: "a",
            provider: { credentials: async () => CREDS },
            identity: async () => ({ account: "999999999999", arn: "arn" }),
          },
        ],
      },
    );
    expect(report.status).toBe("PRECONDITION_FAILED");
    expect(report.issues[0]?.path).toBe("stack.credentials.slots.a.accountId");
  });
  it("aborts when the endpoint token reaches the plan JSON", async () => {
    // The fake prints the endpoint's response into the plan JSON, as a hostile configuration could.
    const { ctx } = await context({
      fake: { showReplace: ["s3cret", "AWS_CONTAINER_AUTHORIZATION_TOKEN"] },
    });
    const report = await runPlanJob(planJob(), ctx);
    expect(report.status).toBe("FAILED");
    expect(report.issues[0]?.path).toBe("output");
    expect(report.issues[0]?.message).toMatch(
      /known:credentials-endpoint-token/,
    );
  });
  it("aborts on a credential pattern in the output and withholds it from the log", async () => {
    const { ctx, artifacts } = await context({
      fake: { planOutput: "debug: AKIAIOSFODNN7EXAMPLE leaked\n" },
    });
    const report = await runPlanJob(planJob(), ctx);
    expect(report.status).toBe("FAILED");
    expect(report.issues[0]?.message).toMatch(/aws-access-key-id/);
    const log = new TextDecoder().decode(
      artifacts.stored.find((a) => a.name === "terraform.log")?.body,
    );
    expect(log).not.toContain("AKIA");
  });
  it("refuses a delete that a removed block runs a provisioner for, using the source scan", async () => {
    const { ctx } = await context({
      stage: "stage2",
      fake: { plan: join(FIXTURES, "plan-removed-block.json") },
    });
    const report = await runPlanJob(planJob(), ctx);
    expect(report.status).toBe("PRECONDITION_FAILED");
    expect(report.issues).toEqual([
      {
        path: 'provisioners["terraform_data.gone"]',
        message: "a removed block for this resource carries a provisioner",
      },
    ]);
  });
  it("falls back to the conservative rules, with a warning, when the scan misses a module", async () => {
    const { ctx } = await context({
      fake: { modules: [{ Key: "", Source: "", Dir: "." }] },
    });
    const report = await runPlanJob(planJob(), ctx);
    expect(report.status).toBe("PLANNED");
    expect(report.warnings).toContainEqual({
      kind: "source-scan",
      issues: [
        {
          file: "module.child",
          message:
            "the plan's configuration has this module but the scan did not read it",
        },
      ],
    });
  });
  it("refuses before init: missing lock file, a provider off the list, the wrong Terraform", async () => {
    const missing = await runPlanJob(
      planJob(),
      (await context({ lockFile: null })).ctx,
    );
    expect(missing).toMatchObject({
      status: "PRECONDITION_FAILED",
      issues: [{ path: "lockFile" }],
    });
    const external = await runPlanJob(
      planJob(),
      (
        await context({
          lockFile: `provider "registry.terraform.io/hashicorp/external" {\n  version = "2.3.4"\n  hashes = [\n    "h1:abc=",\n  ]\n}\n`,
        })
      ).ctx,
    );
    expect(external.status).toBe("PRECONDITION_FAILED");
    expect(external.issues[0]?.message).toMatch(
      /hashicorp\/external is refused on every stack/,
    );
    const old = await runPlanJob(
      planJob(),
      (await context({ fake: { version: "1.9.0" } })).ctx,
    );
    expect(old.issues).toEqual([
      {
        path: "stack.terraformVersion",
        message: "the runner's Terraform 1.9.0 does not satisfy ~> 1.15.0",
      },
    ]);
  });
  it("refuses a job record whose allow-list names http or external, before init", async () => {
    const report = await runPlanJob(
      planJob({
        stack: {
          ...STACK,
          providers: {
            allow: [
              {
                source: "registry.terraform.io/hashicorp/http",
                requireObligation: "security",
              },
            ],
          },
        },
      }),
      (await context()).ctx,
    );
    expect(report.status).toBe("PRECONDITION_FAILED");
    expect(report.issues).toEqual([
      {
        path: "stack.providers.allow[0].source",
        message: expect.stringMatching(
          /hashicorp\/http is refused on every stack/,
        ),
      },
    ]);
  });
  it("refuses after init: selected providers off the list, local state", async () => {
    const selected = await runPlanJob(
      planJob(),
      (
        await context({
          fake: {
            selections: { "registry.terraform.io/hashicorp/local": "2.5.0" },
          },
        })
      ).ctx,
    );
    expect(selected.issues[0]?.message).toMatch(
      /hashicorp\/local is not on the stack's allow-list/,
    );
    const local = await runPlanJob(
      planJob(),
      (await context({ fake: { backend: "none" } })).ctx,
    );
    expect(local.issues).toEqual([
      {
        path: "backend",
        message: "the stack uses local state; a remote backend is required",
      },
    ]);
  });
  it("refuses a job without the stack's required tags before fetching the source", async () => {
    const setup = await context();
    const stack = { ...STACK, preconditions: { requiredJobTags: ["change"] } };
    const report = await runPlanJob(planJob({ stack }), setup.ctx);
    expect(report.status).toBe("PRECONDITION_FAILED");
    expect(report.issues).toContainEqual(
      expect.objectContaining({ path: "tags.change" }),
    );
    expect(setup.fetched()).toBe(0);
  });
  it("refuses outside a change window without fetching the source", async () => {
    const setup = await context();
    const job = planJob({
      stack: {
        ...STACK,
        preconditions: {
          changeWindows: [
            {
              timeZone: "UTC",
              phases: ["plan"],
              cover: "start",
              blackouts: [
                { start: "2000-01-01T00:00:00Z", end: "2999-01-01T00:00:00Z" },
              ],
            },
          ],
        },
      },
    });
    const report = await runPlanJob(job, setup.ctx);
    expect(report.status).toBe("PRECONDITION_FAILED");
    expect(report.checks[0]?.passed).toBe(false);
    expect(setup.fetched()).toBe(0);
  });
  it("refuses requests that loosen the stack's policy, and stacks with several slots", async () => {
    const { ctx } = await context();
    const loosened = await runPlanJob(
      planJob({
        stack: { ...STACK, provisioners: { mode: "reject", allow: [] } },
        request: { provisionerMode: "exclude" },
      }),
      ctx,
    );
    expect(loosened.issues[0]?.path).toBe("provisioners.mode");
    // A slot the run holds no session for is refused, naming it.
    const slots = await runPlanJob(
      planJob({
        stack: { ...STACK, credentials: { slots: [{ id: "a" }, { id: "b" }] } },
      }),
      ctx,
    );
    expect(slots.issues.map((i) => i.path)).toEqual([
      "stack.credentials.slots.a",
      "stack.credentials.slots.b",
    ]);
    const undeclared = await runPlanJob(
      planJob({
        stack: { ...STACK, variables: { image_tag: { type: "string" } } },
        variables: { image_tag: "v1", other: "x" },
      }),
      ctx,
    );
    expect(undeclared.status).toBe("PRECONDITION_FAILED");
    expect(undeclared.issues.map((i) => i.path)).toEqual(["variables.other"]);
  });
  it("applies the plan-phase preconditions to the targeted plan", async () => {
    const { ctx } = await context();
    const report = await runPlanJob(
      planJob({ request: { preconditions: { plan: { maxChanges: 1 } } } }),
      ctx,
    );
    expect(report.status).toBe("PRECONDITION_FAILED");
    expect(report.issues[0]?.path).toBe("preconditions.plan.maxChanges");
  });
});

/** The tree digest of the source a context serves (for applies whose fake setup differs from the plan's). */
async function servedDigest(ctx: RunnerContext): Promise<string> {
  const destination = await scratchDir("digest");
  try {
    const archive = await ctx.source.fetch(PINNED);
    return (
      await extractArchive({
        body: archive.body,
        destination,
        stripTopLevel: archive.stripTopLevel,
        scope: ".",
      })
    ).digest;
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}
const withSource = async (
  job: ApplyJob,
  ctx: RunnerContext,
): Promise<ApplyJob> => ({
  ...job,
  source: { ...job.source, digest: await servedDigest(ctx) },
});

describe("apply job", () => {
  async function planned() {
    const setup = await context({
      fake: { plan: join(FIXTURES, "plan-exclusion-targeted.json") },
    });
    const report = await runPlanJob(planJob(), setup.ctx);
    expect(report.status).toBe("PLANNED");
    const bin = setup.artifacts.stored.find((a) => a.name === "plan.bin")
      ?.body as Uint8Array;
    const job: ApplyJob = {
      kind: "apply",
      jobId: "job2",
      planId: "plan1",
      stack: STACK,
      source: { ...PINNED, digest: report.plan?.sourceDigest ?? "" },
      lockTimeoutSec: 30,
      deadline: Date.now() + 10 * 60_000,
      graceMs: 60_000,
      plan: {
        sha256: report.plan?.sha256 ?? "",
        fingerprint: report.plan?.fingerprint ?? "",
        obligationFingerprints: report.plan?.obligationFingerprints ?? {},
        obligations: [{ id: "platform", scope: "all" }],
      },
    };
    return { bin, job };
  }
  it("verifies the plan hash, re-checks and applies", async () => {
    const { bin, job } = await planned();
    const { ctx, artifacts } = await context({
      fake: { plan: join(FIXTURES, "plan-exclusion-targeted.json") },
      context: { fetchPlanFile: async () => bin },
    });
    const report = await runApplyJob(job, ctx);
    expect(report).toMatchObject({ status: "SUCCEEDED", issues: [] });
    const log = new TextDecoder().decode(
      artifacts.stored.find((a) => a.name === "terraform.log")?.body,
    );
    expect(log).toContain("Apply complete!");
  });
  it("refuses a plan file whose hash or fingerprint does not match the record", async () => {
    const { bin, job } = await planned();
    const tampered = new Uint8Array(bin);
    tampered[0] = (tampered[0] ?? 0) ^ 1;
    const { ctx } = await context({
      context: { fetchPlanFile: async () => tampered },
    });
    expect(
      (await runApplyJob(await withSource(job, ctx), ctx)).issues[0]?.path,
    ).toBe("plan.sha256");
    const other = await context({
      fake: { plan: join(FIXTURES, "plan-exclusion-targeted.json") },
      context: { fetchPlanFile: async () => bin },
    });
    const report = await runApplyJob(
      { ...job, plan: { ...job.plan, fingerprint: "hmac-sha256:00" } },
      other.ctx,
    );
    expect(report.issues[0]?.path).toBe("plan.fingerprint");
  });
  it("refuses a saved plan that would run a provisioner", async () => {
    const { bin, job } = await planned();
    // The plan file points the fake at the full plan, which has provisioner changes.
    const full = new TextEncoder().encode(
      JSON.stringify({
        fake: join(FIXTURES, "plan-exclusion.json"),
        targets: [],
      }),
    );
    const { ctx } = await context({
      context: { fetchPlanFile: async () => full },
    });
    const hash = createHash("sha256").update(full).digest("hex");
    const report = await runApplyJob(
      await withSource({ ...job, plan: { ...job.plan, sha256: hash } }, ctx),
      ctx,
    );
    expect(report.status).toBe("PRECONDITION_FAILED");
    expect(report.issues).toEqual([
      {
        path: "provisioners",
        message:
          "the saved plan has changes that would run prohibited provisioners",
      },
    ]);
    expect(bin.length).toBeGreaterThan(0);
  });
  it("times out a hanging apply and records that the lock may be held, with its ID", async () => {
    const { bin, job } = await planned();
    const { ctx } = await context({
      fake: {
        plan: join(FIXTURES, "plan-exclusion-targeted.json"),
        apply: "hang",
      },
      context: { fetchPlanFile: async () => bin },
    });
    const started = Date.now();
    const report = await runApplyJob(
      await withSource(
        { ...job, deadline: Date.now() + 2500, graceMs: 1000 },
        ctx,
      ),
      ctx,
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(report.status).toBe("TIMED_OUT");
    expect(report.lock).toEqual({
      mayBeHeld: true,
      id: "6f1c2b7e-0000-4000-8000-000000000001",
    });
  });
});
