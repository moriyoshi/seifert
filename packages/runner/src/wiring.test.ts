import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type BlobStore,
  type BlobWritten,
  credentialsContext,
  type JobRecord,
  type Source,
  type WorkflowState,
} from "@moriyoshi/seifert-core";
import { ALICE, stackEntry, workflowWorld } from "@moriyoshi/seifert-testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runPlanJob, runUnlockJob } from "./job.js";
import type { RunnerSettings } from "./settings.js";
import {
  FIXTURES,
  fakeTerraform,
  fixtureSource,
  LOCK_FILE,
  PINNED,
  STACK,
  scratchDir,
  sourceFrom,
} from "./test-support/harness.js";
import { RunnerRefusal, type RunnerSessions, wireRun } from "./wiring.js";

const CREDS = {
  accessKeyId: "ASIAQWERTYUIOPASDFGH",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "IQoJb3JpZ2luX2VjEXAMPLESESSION",
  expiration: new Date("2099-01-01T00:00:00Z"),
};

let dir: string;
let terraform: string;
beforeAll(async () => {
  dir = await scratchDir("runner-wiring");
  terraform = await fakeTerraform(dir);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

class MemoryBlob implements BlobStore {
  readonly objects = new Map<
    string,
    { body: Uint8Array; contentType: string }
  >();
  async put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    options: { contentType: string },
  ): Promise<BlobWritten> {
    const bytes =
      body instanceof Uint8Array
        ? body
        : new Uint8Array(await new Response(body).arrayBuffer());
    this.objects.set(key, { body: bytes, contentType: options.contentType });
    const digest = Buffer.from(
      await crypto.subtle.digest("SHA-256", bytes as BufferSource),
    ).toString("hex");
    return {
      key,
      size: bytes.length,
      contentType: options.contentType,
      sha256: digest,
    };
  }
  async get(key: string) {
    const object = this.objects.get(key);
    if (!object) return null;
    return {
      key,
      size: object.body.length,
      contentType: object.contentType,
      sha256: "",
      body: new Response(object.body as BufferSource)
        .body as ReadableStream<Uint8Array>,
    };
  }
  async head() {
    return null;
  }
}

function settingsOf(job: JobRecord): RunnerSettings {
  return {
    SEIFERT_JOB_ID: job.id,
    SEIFERT_STACK: job.stack,
    SEIFERT_PLAN_ID: job.planId ?? "-",
    SEIFERT_BACKEND: "aws",
    SEIFERT_JOB_ROLE_ARN: "arn:aws:iam::222222222222:role/seifert-runner-job",
    SEIFERT_REGION: "ap-northeast-1",
    SEIFERT_STORE_TABLE: "seifert",
    SEIFERT_BLOB_BUCKET: "seifert-blobs",
    SEIFERT_VAULT_KEY_ID: "arn:aws:kms:ap-northeast-1:222222222222:key/v",
    SEIFERT_VAULT_MAC_KEY_ID: "arn:aws:kms:ap-northeast-1:222222222222:key/m",
    SEIFERT_SOURCES: { github: { adapter: "source-github-app", config: {} } },
    SEIFERT_TERRAFORM: terraform,
    SEIFERT_PROVIDER_MIRROR: join(dir, "mirror"),
    SEIFERT_WORK_ROOT: join(dir, "work"),
    SEIFERT_GRACE_SEC: 120,
    SEIFERT_CANCEL_GRACE_SEC: 60,
    SEIFERT_LOCK_TIMEOUT_SEC: 60,
  };
}

function world(
  account = "111111111111",
  extra: Parameters<typeof stackEntry>[0] = {},
) {
  const w = workflowWorld({
    stacks: {
      net: stackEntry({
        source: { type: "github", repoId: 42, repo: "org/infra", path: "." },
        terraform: { version: "~> 1.15.0" },
        variables: {},
        ...extra,
      }),
    },
    start: Date.now(),
  });
  const blob = new MemoryBlob();
  const fixture = sourceFrom(
    fixtureSource("stage3", {
      ".fake-terraform.json": JSON.stringify({
        plan: join(FIXTURES, "plan-exclusion.json"),
        targeted: join(FIXTURES, "plan-exclusion-targeted.json"),
      }),
      ".terraform.lock.hcl": LOCK_FILE,
    }),
  );
  const fetched: { token?: string }[] = [];
  const source: Source = {
    kind: "github",
    resolve: async () => {
      throw new Error("not in the runner");
    },
    mint: async () => null,
    fetch: async (pinned, access) => {
      fetched.push(access ? { token: access.token } : {});
      return fixture.fetch(pinned);
    },
  };
  const targets: { roleArn: string; sourceIdentityOf: string }[] = [];
  const lent: {
    accessKeyId: string;
    mode: string;
    roleArn?: string;
    sourceIdentityOf: string;
  }[] = [];
  const sessions: RunnerSessions = {
    job: { credentials: async () => CREDS },
    target: (options) => {
      targets.push(options);
      return {
        credentials: async () => CREDS,
        identity: async () => ({
          account,
          arn: `arn:aws:sts::${account}:assumed-role/seifert-plan/x`,
        }),
      };
    },
    lent: (options) => {
      lent.push({
        accessKeyId: options.credentials.accessKeyId,
        mode: options.mode,
        ...(options.roleArn ? { roleArn: options.roleArn } : {}),
        sourceIdentityOf: options.sourceIdentityOf,
      });
      return {
        credentials: async () => ({
          accessKeyId: options.credentials.accessKeyId,
          secretAccessKey: options.credentials.secretAccessKey,
          sessionToken: options.credentials.sessionToken,
          expiration: new Date(options.credentials.expiration),
        }),
        identity: async () => ({
          account,
          arn: `arn:aws:sts::${account}:assumed-role/slot/x`,
        }),
      };
    },
  };
  const backends = {
    store: () => w.store,
    blob: () => blob,
    vault: () => w.vault,
    source: () => source,
  };
  return { ...w, blob, fetched, targets, lent, sessions, backends };
}

async function runningPlan(w: ReturnType<typeof world>) {
  const stack = w.registry.get("net");
  if (!stack) throw new Error("net");
  const submitted = await w.scheduler.submit({
    stack,
    kind: "plan",
    requester: ALICE,
    timeoutMs: 600_000,
    ref: "refs/heads/main",
  });
  if (!submitted.ok) throw new Error(submitted.message);
  let state: WorkflowState = { jobId: submitted.job.id };
  for (const step of ["prepare", "waitForLease", "beforeRun"] as const)
    state = await w.workflow.step(step, state);
  return (await w.store.getJob(submitted.job.id)) as JobRecord;
}

describe("runner wiring", () => {
  it("runs a plan job from its record through the job session, and Finalize records it", async () => {
    const w = world();
    const job = await runningPlan(w);
    const wired = await wireRun({
      settings: settingsOf(job),
      backends: w.backends,
      sessions: w.sessions,
      inheritedEnv: process.env,
      now: Date.now,
    });
    expect(wired.job).toMatchObject({
      kind: "plan",
      jobId: job.id,
      planId: job.planId,
      lock: true,
      stack: {
        name: "net",
        accountId: "111111111111",
        region: "ap-northeast-1",
      },
    });
    expect(w.targets).toEqual([
      {
        roleArn: "arn:aws:iam::111111111111:role/seifert-plan",
        region: "ap-northeast-1",
        sourceIdentityOf: ALICE.canonicalId,
      },
    ]);
    expect(wired.context.source.token).toBe("ghs_token1");
    const report = await runPlanJob(wired.job as never, {
      ...wired.context,
      killGraceMs: 200,
    });
    expect(report.status).toBe("PLANNED");
    expect(report.checks).toContainEqual(
      expect.objectContaining({ path: "target.accountId", passed: true }),
    );
    expect(w.fetched).toEqual([{ token: "ghs_token1" }]);
    await wired.record(report);
    expect([...w.blob.objects.keys()].sort()).toEqual([
      `jobs/${job.id}/plan-terraform.log`,
      `plans/${job.planId}/plan.bin`,
      `plans/${job.planId}/plan.json`,
    ]);
    const records = await w.store.readRunnerRecords(job.id);
    expect(records.artifacts.map((a) => a.name).sort()).toEqual([
      "plan-terraform.log",
      "plan.bin",
      "plan.json",
    ]);
    expect(records.reports.plan?.status).toBe("PLANNED");
    const finalized = await w.workflow.finalize({
      jobId: job.id,
      failure: { error: "Seifert.RunnerStopped" },
    });
    expect(finalized.next).toBe("gate");
    const plan = await w.store.getPlan(job.planId as string);
    expect(plan?.sha256).toBe(report.plan?.sha256);
    expect(plan?.source?.digest).toBe(report.plan?.sourceDigest);
  });

  it("serves a plan's slots with read-only roles and an apply's with the decrypted lent credentials", async () => {
    const w = world("111111111111", {
      credentials: {
        slots: [
          {
            id: "prod",
            accountId: "111111111111",
            mode: "assume",
            roleArn: "arn:aws:iam::111111111111:role/seifert-apply-prod",
            principalBinding: "identity-center",
          },
          {
            id: "dns",
            accountId: "111111111111",
            mode: "direct",
            planRoleArn: "arn:aws:iam::111111111111:role/seifert/x/dns-plan",
            principalBinding: "identity-center",
          },
        ],
      },
    });
    const job = await runningPlan(w);
    const planWired = await wireRun({
      settings: settingsOf(job),
      backends: w.backends,
      sessions: w.sessions,
      inheritedEnv: process.env,
      now: Date.now,
    });
    expect(planWired.context.slots?.map((s) => s.id)).toEqual(["prod", "dns"]);
    expect(w.targets.map((t) => t.roleArn)).toEqual([
      "arn:aws:iam::111111111111:role/seifert-plan",
      "arn:aws:iam::111111111111:role/seifert-plan",
      "arn:aws:iam::111111111111:role/seifert/x/dns-plan",
    ]);
    const report = await runPlanJob(planWired.job as never, {
      ...planWired.context,
      killGraceMs: 200,
    });
    expect(report.status).toBe("PLANNED");
    await planWired.record(report);
    await w.workflow.finalize({
      jobId: job.id,
      failure: { error: "Seifert.RunnerStopped" },
    });
    await w.workflow.gate({ jobId: job.id, next: "gate" });
    const planId = job.planId as string;
    const lend = async (slot: string, accessKeyId: string) => {
      const credentials = {
        accessKeyId,
        secretAccessKey: `${slot}-secret-${"x".repeat(30)}`,
        sessionToken: `${slot}-session-${"y".repeat(30)}`,
        expiration: new Date(w.clock.now() + 4 * 3_600_000).toISOString(),
      };
      const supplied = await w.scheduler.supplyCredentials({
        planId,
        slot,
        planJobId: job.id,
        ciphertext: await w.vault.encrypt(
          new TextEncoder().encode(JSON.stringify(credentials)),
          credentialsContext({
            planJobId: job.id,
            planId,
            slot,
            principal: "email:bob@example.com",
          }),
        ),
        principal: { ...ALICE, canonicalId: "email:bob@example.com" },
        callerArn: "arn:aws:sts::111111111111:assumed-role/x/bob",
        mode: slot === "prod" ? "assume" : "direct",
        accountId: "111111111111",
        suppliedAt: w.clock.now(),
        expiresAt: Date.parse(credentials.expiration),
      });
      expect(supplied.ok).toBe(true);
    };
    await lend("prod", "ASIAPRODPRODPRODPROD");
    await lend("dns", "ASIADNSDNSDNSDNSDNS0");
    await w.workflow.gate({ jobId: job.id, next: "gate" });
    expect((await w.store.getJob(job.id))?.status).toBe("ARMED");
    const stack = w.registry.get("net");
    if (!stack) throw new Error("net");
    const apply = await w.scheduler.submit({
      stack,
      kind: "apply",
      requester: ALICE,
      timeoutMs: 600_000,
      planId,
    });
    if (!apply.ok) throw new Error(apply.message);
    let state: WorkflowState = { jobId: apply.job.id };
    for (const step of ["prepare", "waitForLease", "beforeRun"] as const)
      state = await w.workflow.step(step, state);
    const running = (await w.store.getJob(apply.job.id)) as JobRecord;
    const applyWired = await wireRun({
      settings: settingsOf(running),
      backends: w.backends,
      sessions: w.sessions,
      inheritedEnv: process.env,
      now: Date.now,
    });
    expect(applyWired.context.slots?.map((s) => s.id)).toEqual(["prod", "dns"]);
    // Decrypted under the plan job's context; assume mode carries the role and the supplier.
    expect(w.lent).toEqual([
      {
        accessKeyId: "ASIAPRODPRODPRODPROD",
        mode: "assume",
        roleArn: "arn:aws:iam::111111111111:role/seifert-apply-prod",
        sourceIdentityOf: "email:bob@example.com",
      },
      {
        accessKeyId: "ASIADNSDNSDNSDNSDNS0",
        mode: "direct",
        sourceIdentityOf: "email:bob@example.com",
      },
    ]);
    // The lent secrets themselves are known values for the scanner.
    expect(
      applyWired.context.slots?.[0]?.knownSecrets?.map((s) => s.name),
    ).toEqual(["lent-secret-access-key", "lent-session-token"]);
  });

  it("refuses a session in another account before init", async () => {
    const w = world("999999999999");
    const job = await runningPlan(w);
    const wired = await wireRun({
      settings: settingsOf(job),
      backends: w.backends,
      sessions: w.sessions,
      inheritedEnv: process.env,
      now: Date.now,
    });
    const report = await runPlanJob(wired.job as never, wired.context);
    expect(report.status).toBe("PRECONDITION_FAILED");
    expect(report.issues[0]?.path).toBe("target.accountId");
  });

  it("refuses a job whose record names another stack or plan, and reports the refusal", async () => {
    const w = world();
    const job = await runningPlan(w);
    for (const wrong of [
      { SEIFERT_STACK: "other" },
      { SEIFERT_PLAN_ID: "plan-x" },
    ]) {
      await expect(
        wireRun({
          settings: { ...settingsOf(job), ...wrong },
          backends: w.backends,
          sessions: w.sessions,
          inheritedEnv: process.env,
          now: Date.now,
        }),
      ).rejects.toBeInstanceOf(RunnerRefusal);
    }
    const records = await w.store.readRunnerRecords(job.id);
    expect(records.reports.plan).toMatchObject({
      status: "FAILED",
      lock: { mayBeHeld: false },
    });
    await expect(
      wireRun({
        settings: { ...settingsOf(job), SEIFERT_JOB_ID: "missing" },
        backends: w.backends,
        sessions: w.sessions,
        inheritedEnv: process.env,
        now: Date.now,
      }),
    ).rejects.toThrow(/not in the store/);
  });
});

describe("unlock job", () => {
  async function unlockContext(fake: Record<string, unknown> = {}) {
    const w = world();
    const wiredStack = { ...STACK };
    const source = sourceFrom(
      fixtureSource("stage3", {
        ".fake-terraform.json": JSON.stringify(fake),
        ".terraform.lock.hcl": LOCK_FILE,
      }),
    );
    return {
      job: {
        kind: "unlock" as const,
        jobId: "unlock1",
        planId: "-",
        stack: wiredStack,
        source: PINNED,
        lockTimeoutSec: 60,
        deadline: Date.now() + 600_000,
        graceMs: 120_000,
      },
      context: {
        terraform,
        providerMirror: join(dir, "mirror"),
        workRoot: join(dir, "work"),
        inheritedEnv: process.env,
        now: Date.now,
        killGraceMs: 200,
        source,
        fetchPlanFile: async () => {
          throw new Error("not an apply");
        },
        credentials: { credentials: async () => CREDS },
        fingerprintKey: w.vault.fingerprintKey,
        artifacts: {
          put: async (name: string) => ({
            name,
            sha256: "0".repeat(64),
            size: 0,
            location: name,
          }),
        },
      },
    };
  }

  it("force-unlocks the recorded lock ID", async () => {
    const { job, context } = await unlockContext();
    const report = await runUnlockJob(
      { ...job, lockId: "6f1c2b7e-0000-4000-8000-000000000001" },
      context,
    );
    expect(report.status).toBe("SUCCEEDED");
    expect(report.checks.at(-1)?.message).toBe(
      "released lock 6f1c2b7e-0000-4000-8000-000000000001",
    );
  });

  it("reads the lock ID from the backend when none was recorded, and succeeds when none is held", async () => {
    const seen: unknown[] = [];
    const { job, context } = await unlockContext({
      backendConfig: {
        bucket: "state",
        key: "net.tfstate",
        use_lockfile: true,
      },
    });
    const held = await runUnlockJob(job, {
      ...context,
      backendLock: async (backend) => {
        seen.push(backend);
        return "abc-123";
      },
    });
    expect(held.status).toBe("SUCCEEDED");
    expect(seen).toEqual([
      {
        type: "s3",
        config: { bucket: "state", key: "net.tfstate", use_lockfile: true },
      },
    ]);
    const none = await runUnlockJob(job, {
      ...context,
      backendLock: async () => null,
    });
    expect(none.status).toBe("SUCCEEDED");
    expect(none.checks.at(-1)?.message).toMatch(/holds no state lock/);
  });

  it("fails clearly when no lock ID was recorded and the backend's lock cannot be read", async () => {
    const { job, context } = await unlockContext();
    const report = await runUnlockJob(job, context);
    expect(report.status).toBe("FAILED");
    expect(report.issues[0]).toMatchObject({ path: "unlock.lockId" });
    const failing = await unlockContext({ forceUnlock: "fail" });
    const refused = await runUnlockJob(
      { ...failing.job, lockId: "abc" },
      failing.context,
    );
    expect(refused.status).toBe("FAILED");
  });
});
