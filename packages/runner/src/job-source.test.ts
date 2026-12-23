import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SourceError } from "@moriyoshi/seifert-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runApplyJob, runPlanJob } from "./job.js";
import type { ApplyJob, PlanJob, RunnerContext } from "./ports.js";
import {
  FIXTURES,
  fakeGenerator,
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
import { streamOf, tarGz } from "./test-support/tar.js";

const TOKEN = "ghs_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const CREDS = {
  accessKeyId: "ASIAQWERTYUIOPASDFGH",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "IQoJb3JpZ2luX2VjEXAMPLESESSION",
  expiration: new Date("2099-01-01T00:00:00Z"),
};
const FAKE = JSON.stringify({
  plan: join(FIXTURES, "plan-exclusion-targeted.json"),
  targeted: join(FIXTURES, "plan-exclusion-targeted.json"),
  modules: [
    { Key: "", Source: "", Dir: "." },
    { Key: "child", Source: "./child", Dir: "child" },
  ],
});

let dir: string;
let terraform: string;
let generator: string;
beforeAll(async () => {
  dir = await scratchDir("runner-source");
  terraform = await fakeTerraform(dir);
  generator = await fakeGenerator(dir);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function context(
  files: Record<string, string>,
  extra: Partial<RunnerContext> = {},
): Promise<RunnerContext & { fetches(): number; log(): string }> {
  const artifacts = memoryArtifacts();
  const source = sourceFrom(fixtureSource("stage3", files), TOKEN);
  return {
    terraform,
    providerMirror: join(dir, "mirror"),
    workRoot: join(dir, "work"),
    inheritedEnv: { ...process.env, AWS_SECRET_ACCESS_KEY: "runner-own" },
    now: Date.now,
    killGraceMs: 200,
    source,
    fetchPlanFile: async () => {
      throw new Error("not an apply");
    },
    credentials: { credentials: async () => CREDS },
    fingerprintKey: await fingerprintKey(),
    artifacts: artifacts.sink,
    generators: {
      errtraq: { version: "1.2.3", command: generator },
    },
    fetches: () => source.fetches(),
    log: () =>
      new TextDecoder().decode(
        artifacts.stored.find((a) => a.name === "terraform.log")?.body,
      ),
    ...extra,
  };
}

const plainFiles = {
  ".fake-terraform.json": FAKE,
  ".terraform.lock.hcl": LOCK_FILE,
};

async function applyOf(
  plan: Awaited<ReturnType<typeof runPlanJob>>,
  job: PlanJob,
): Promise<ApplyJob> {
  return {
    kind: "apply",
    jobId: "job2",
    planId: "plan1",
    stack: job.stack,
    source: { ...job.source, digest: plan.plan?.sourceDigest ?? "" },
    lockTimeoutSec: 30,
    deadline: Date.now() + 10 * 60_000,
    graceMs: 60_000,
    plan: {
      sha256: plan.plan?.sha256 ?? "",
      fingerprint: plan.plan?.fingerprint ?? "",
      obligationFingerprints: plan.plan?.obligationFingerprints ?? {},
      obligations: [{ id: "platform", scope: "all" }],
      ...(plan.plan?.generator ? { generator: plan.plan.generator } : {}),
    },
  };
}

describe("the pinned source in the runner", () => {
  it("records the tree digest and refuses an apply whose source changed", async () => {
    const ctx = await context(plainFiles);
    let bin: Uint8Array | undefined;
    const report = await runPlanJob(planJob(), {
      ...ctx,
      artifacts: {
        put: async (name, body, type) => {
          if (name === "plan.bin") bin = body;
          return ctx.artifacts.put(name, body, type);
        },
      },
    });
    expect(report.status).toBe("PLANNED");
    expect(report.plan?.sourceDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const apply = await applyOf(report, planJob());
    const same = await context(plainFiles, {
      fetchPlanFile: async () => bin as Uint8Array,
    });
    expect((await runApplyJob(apply, same)).status).toBe("SUCCEEDED");
    const changed = await context(
      { ...plainFiles, "extra.tf": "# pushed after the plan\n" },
      { fetchPlanFile: async () => bin as Uint8Array },
    );
    const refused = await runApplyJob(apply, changed);
    expect(refused).toMatchObject({
      status: "PRECONDITION_FAILED",
      issues: [{ path: "source.digest" }],
    });
    const undigested = await runApplyJob(
      { ...apply, source: PINNED },
      await context(plainFiles, {
        fetchPlanFile: async () => bin as Uint8Array,
      }),
    );
    expect(undigested.issues).toEqual([
      {
        path: "source.digest",
        message: "an apply needs the tree digest its plan job recorded",
      },
    ]);
  });

  it("refuses a pinned source that is not the stack's, or not pinned, before fetching", async () => {
    const ctx = await context(plainFiles);
    const other = await runPlanJob(
      planJob({ source: { ...PINNED, repoId: 7 } }),
      ctx,
    );
    expect(other).toMatchObject({
      status: "PRECONDITION_FAILED",
      issues: [{ path: "source.repoId" }],
    });
    const mutable = await runPlanJob(
      planJob({ source: { ...PINNED, sha: "main" } as typeof PINNED }),
      ctx,
    );
    expect(mutable.issues[0]?.path).toBe("source.sha");
    expect(ctx.fetches()).toBe(0);
  });

  it("refuses an unsafe archive", async () => {
    const ctx = await context(plainFiles, {
      source: {
        fetch: async () => ({
          format: "tar.gz",
          stripTopLevel: false,
          body: streamOf(tarGz([{ name: "../../escape.tf", body: "x" }])),
        }),
      },
    });
    const report = await runPlanJob(planJob(), ctx);
    expect(report.status).toBe("PRECONDITION_FAILED");
    expect(report.issues[0]?.path).toBe("source.archive");
  });

  it("fails on a fetch error", async () => {
    const ctx = await context(plainFiles, {
      source: {
        fetch: async () => {
          throw new SourceError(
            "unavailable",
            "GitHub failed the archive (502)",
          );
        },
      },
    });
    expect(await runPlanJob(planJob(), ctx)).toMatchObject({
      status: "FAILED",
      issues: [
        {
          path: "source",
          message: "unavailable: GitHub failed the archive (502)",
        },
      ],
    });
  });

  it("treats the source token as a known secret", async () => {
    const ctx = await context({
      ...plainFiles,
      ".fake-terraform.json": JSON.stringify({
        ...JSON.parse(FAKE),
        planOutput: `leaked ${TOKEN}\n`,
      }),
    });
    const report = await runPlanJob(planJob(), ctx);
    expect(report.status).toBe("FAILED");
    expect(report.issues[0]?.message).toMatch(/source-token|github-token/);
    expect(ctx.log()).not.toContain(TOKEN);
  });

  it("extracts only the scope and plans the stack's path", async () => {
    const stack = {
      ...STACK,
      source: { ...STACK.source, path: "envs/prod", scope: "envs/prod" },
    };
    const source = { ...PINNED, path: "envs/prod", scope: "envs/prod" };
    const ctx = await context(
      {},
      {
        source: sourceFrom(async (root) => {
          // Outside the scope: never extracted.
          await fixtureSource("stage3", plainFiles)(root);
          await mkdir(join(root, "envs"), { recursive: true });
          await cp(
            join(FIXTURES, "terraform", "stage3"),
            join(root, "envs", "prod"),
            {
              recursive: true,
            },
          );
          for (const [name, text] of Object.entries(plainFiles))
            await writeFile(join(root, "envs", "prod", name), text);
        }),
      },
    );
    const report = await runPlanJob(planJob({ stack, source }), ctx);
    expect(report.status).toBe("PLANNED");
  });
});

describe("generator steps", () => {
  const stack = {
    ...STACK,
    generator: {
      tool: "errtraq" as const,
      version: "1.2.3",
      stackFile: "stack.ts",
      lockFile: "generated.lock.hcl",
    },
  };
  const generated = (config: Record<string, unknown> = {}) => ({
    "stack.ts": "export default {};\n",
    "generated.lock.hcl": LOCK_FILE,
    ".fake-generator.json": JSON.stringify({
      files: {
        ".fake-terraform.json": FAKE,
        "main.tf": 'resource "terraform_data" "plain" {}\n',
        "child/main.tf": "\n",
      },
      ...config,
    }),
  });

  it("plans the generated root and records the generator", async () => {
    const ctx = await context(generated({ env: true }));
    let env: Record<string, string> | undefined;
    const report = await runPlanJob(planJob({ stack }), {
      ...ctx,
      progress: () => {},
      artifacts: {
        put: async (name, body, type) => {
          if (name === "plan.bin" && !env) {
            const work = join(dir, "work");
            const [job] = await readdir(work);
            env = JSON.parse(
              await readFile(
                join(work, job as string, "generated", "env.json"),
                "utf8",
              ),
            );
          }
          return ctx.artifacts.put(name, body, type);
        },
      },
    });
    expect(report.status).toBe("PLANNED");
    expect(report.plan?.generator).toMatchObject({
      tool: "errtraq",
      version: "1.2.3",
    });
    expect(report.plan?.generator?.digest).toMatch(/^sha256:/);
    // The generator saw nothing of the runner's or the target's credentials.
    // macOS adds `__CF_USER_TEXT_ENCODING` to every process it starts.
    const names = Object.keys(env ?? {}).filter(
      (n) => n !== "__CF_USER_TEXT_ENCODING",
    );
    expect(names.sort()).toEqual([
      "HOME",
      "LANG",
      "NO_COLOR",
      "PATH",
      "TMPDIR",
    ]);
    expect(env?.PATH).toBe(join(dir, "generator-bin"));
  });

  it("regenerates for an apply and refuses a root that differs", async () => {
    let bin: Uint8Array | undefined;
    const capture = (ctx: RunnerContext): RunnerContext => ({
      ...ctx,
      artifacts: {
        put: async (name, body, type) => {
          if (name === "plan.bin") bin = body;
          return ctx.artifacts.put(name, body, type);
        },
      },
    });
    const job = planJob({ stack });
    const plan = await runPlanJob(job, capture(await context(generated())));
    expect(plan.status).toBe("PLANNED");
    const apply = await applyOf(plan, job);
    const ok = await runApplyJob(
      apply,
      await context(generated(), {
        fetchPlanFile: async () => bin as Uint8Array,
      }),
    );
    expect(ok.status).toBe("SUCCEEDED");
    const drifting = planJob({ stack });
    const random = await runPlanJob(
      drifting,
      capture(await context(generated({ random: true }))),
    );
    const again = await runApplyJob(
      await applyOf(random, drifting),
      await context(generated({ random: true }), {
        fetchPlanFile: async () => bin as Uint8Array,
      }),
    );
    expect(again).toMatchObject({
      status: "PRECONDITION_FAILED",
      issues: [{ path: "generator.digest" }],
    });
  });

  it("refuses a generator version the image does not ship", async () => {
    const ctx = await context(generated(), {
      generators: { errtraq: { version: "1.2.4", command: generator } },
    });
    const report = await runPlanJob(planJob({ stack }), ctx);
    expect(report).toMatchObject({
      status: "PRECONDITION_FAILED",
      issues: [
        {
          path: "generator",
          message: "the runner image ships errtraq 1.2.4, the stack pins 1.2.3",
        },
      ],
    });
    const none = await runPlanJob(
      planJob({ stack }),
      await context(generated(), { generators: {} }),
    );
    expect(none.issues[0]?.message).toBe(
      "the runner image does not ship errtraq",
    );
  });

  it("fails a generator that exits non-zero or prints a secret", async () => {
    const failing = await runPlanJob(
      planJob({ stack }),
      await context(generated({ exit: 3 })),
    );
    expect(failing).toMatchObject({
      status: "FAILED",
      issues: [{ path: "generator", message: "errtraq exited with 3" }],
    });
    const leaking = await context(generated({ print: `token ${TOKEN}\n` }));
    const leaked = await runPlanJob(planJob({ stack }), leaking);
    expect(leaked.status).toBe("FAILED");
    expect(leaked.issues[0]?.message).toMatch(/matched the/);
    expect(leaking.log()).not.toContain(TOKEN);
  });

  it("stops a hanging generator at the deadline", async () => {
    const started = Date.now();
    const report = await runPlanJob(
      planJob({ stack, deadline: Date.now() + 2000, graceMs: 1000 }),
      await context(generated({ hang: true })),
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(report.status).toBe("TIMED_OUT");
  });

  it("refuses a lock file the generator also wrote", async () => {
    const ctx = await context(
      generated({
        files: {
          ".fake-terraform.json": FAKE,
          ".terraform.lock.hcl": LOCK_FILE,
        },
      }),
    );
    const report = await runPlanJob(planJob({ stack }), ctx);
    expect(report.issues[0]?.path).toBe("generator.lockFile");
  });
});
