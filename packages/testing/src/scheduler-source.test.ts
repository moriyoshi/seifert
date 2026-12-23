import {
  type JobRecord,
  type PinnedSource,
  parseStackSource,
  Scheduler,
  type Source,
  SourceError,
  type SourceRequest,
  type StackSource,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "./memory-store.js";
import {
  ALICE,
  SequentialIds,
  testStack,
  VirtualClock,
} from "./store-contract.js";

const HEAD = "a".repeat(40);
const DIGEST = `sha256:${"d".repeat(64)}`;
const RESULT = {
  sha256: "1".repeat(64),
  jsonSha256: "2".repeat(64),
  fingerprint: `hmac-sha256:${"3".repeat(64)}`,
  obligationFingerprints: {},
};

const parsed = (raw: Record<string, unknown>): StackSource => {
  const result = parseStackSource(raw, "source");
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.source;
};
const GITHUB = parsed({ type: "github", repoId: 42, repo: "org/infra" });

/** A `Source` that pins every allowed ref to HEAD and records what it was asked. */
function fakeSource(): Source & {
  asked: { request: SourceRequest; allowedRefs?: readonly string[] }[];
} {
  const asked: { request: SourceRequest; allowedRefs?: readonly string[] }[] =
    [];
  return {
    kind: "github",
    asked,
    async resolve(stack, request, options = {}) {
      asked.push({
        request,
        ...(options.allowedRefs ? { allowedRefs: options.allowedRefs } : {}),
      });
      if (stack.kind !== "github") throw new SourceError("invalid", "kind");
      if (
        options.allowedRefs &&
        !options.allowedRefs.includes(request.ref ?? "")
      )
        throw new SourceError(
          "not-allowed",
          `${request.ref} is not allowed`,
          "ref",
        );
      if (request.ref === "refs/heads/missing")
        throw new SourceError("not-found", "no such ref", "ref");
      return {
        kind: "github",
        type: stack.type,
        repoId: stack.repoId,
        repo: stack.repo,
        ref: request.ref ?? "",
        sha: request.sha ?? HEAD,
        path: stack.path,
        scope: stack.scope,
      };
    },
    async mint() {
      return null;
    },
    async fetch() {
      throw new Error("not in the scheduler");
    },
  };
}

function world(allowedRefs?: string[]) {
  const clock = new VirtualClock();
  const store = new MemoryStore({ clock });
  const source = fakeSource();
  const scheduler = new Scheduler({
    store,
    clock,
    ids: new SequentialIds("id"),
    sources: { github: source },
  });
  const stack = testStack("net", "serialize", {
    source: GITHUB,
    ...(allowedRefs ? { preconditions: { allowedRefs } } : {}),
  });
  return { clock, store, source, scheduler, stack };
}

async function planned(
  w: ReturnType<typeof world>,
  digest: string | null = DIGEST,
) {
  const submitted = await w.scheduler.submit({
    stack: w.stack,
    kind: "plan",
    requester: ALICE,
    timeoutMs: 60_000,
    ref: "refs/heads/main",
  });
  if (!submitted.ok) throw new Error(submitted.message);
  const job = submitted.job;
  const acquired = await w.scheduler.acquire(job.id);
  const token = (acquired as { job: JobRecord }).job.fencingToken as number;
  await w.scheduler.start(job.id, token);
  const done = await w.scheduler.finish(
    job.id,
    token,
    { type: "plan.completed", fencingToken: token },
    {
      plan: {
        ...RESULT,
        ...(digest ? { sourceDigest: digest } : {}),
        generator: { tool: "errtraq", version: "1.2.3", digest: DIGEST },
      },
    },
  );
  return { job, done };
}

describe("the scheduler with sources", () => {
  it("pins a plan's source at submission and records the digest on its plan", async () => {
    const w = world();
    const { job, done } = await planned(w);
    expect(job.source).toMatchObject({
      kind: "github",
      sha: HEAD,
      ref: "refs/heads/main",
    });
    expect(job.sha).toBe(HEAD);
    expect(done.ok).toBe(true);
    const plan = await w.store.getPlan(job.planId as string);
    expect(plan?.source).toEqual({
      ...(job.source as PinnedSource),
      digest: DIGEST,
    });
    expect(plan?.generator).toEqual({
      tool: "errtraq",
      version: "1.2.3",
      digest: DIGEST,
    });
    expect(plan?.sha).toBe(HEAD);
  });

  it("reuses the plan's pinned source, digest included, for its apply", async () => {
    const w = world();
    const { job } = await planned(w);
    for (const type of [
      "gate.opened",
      "approval.met",
      "credentials.met",
    ] as const)
      expect((await w.scheduler.advance(job.id, { type })).ok).toBe(true);
    const asked = w.source.asked.length;
    const apply = await w.scheduler.submit({
      stack: w.stack,
      kind: "apply",
      requester: ALICE,
      timeoutMs: 60_000,
      planId: job.planId as string,
    });
    expect(apply.ok && apply.job.source).toEqual({
      ...(job.source as PinnedSource),
      digest: DIGEST,
    });
    expect(w.source.asked.length).toBe(asked);
    const named = await w.scheduler.submit({
      stack: w.stack,
      kind: "apply",
      requester: ALICE,
      timeoutMs: 60_000,
      planId: job.planId as string,
      ref: "refs/heads/other",
    });
    expect(named).toMatchObject({
      ok: false,
      reason: "invalid",
      issues: [{ path: "ref" }],
    });
  });

  it("refuses a plan completion without the source digest", async () => {
    const w = world();
    const { done } = await planned(w, null);
    expect(done).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("passes allowedRefs and reports refusals by path", async () => {
    const w = world(["refs/heads/main"]);
    const refused = await w.scheduler.submit({
      stack: w.stack,
      kind: "plan",
      requester: ALICE,
      timeoutMs: 60_000,
      ref: "refs/heads/dev",
    });
    expect(refused).toMatchObject({
      ok: false,
      reason: "source",
      issues: [{ path: "ref" }],
    });
    expect(w.source.asked.at(-1)?.allowedRefs).toEqual(["refs/heads/main"]);
    const widened = await w.scheduler.submit({
      stack: w.stack,
      kind: "plan",
      requester: ALICE,
      timeoutMs: 60_000,
      ref: "refs/heads/main",
      allowedRefs: ["refs/heads/main", "refs/heads/dev"],
    });
    expect(widened).toMatchObject({ ok: false, reason: "invalid" });
    const missing = world();
    expect(
      await missing.scheduler.submit({
        stack: missing.stack,
        kind: "plan",
        requester: ALICE,
        timeoutMs: 60_000,
        ref: "refs/heads/missing",
      }),
    ).toMatchObject({ ok: false, reason: "source" });
    expect(missing.store.jobs.size).toBe(0);
  });

  it("refuses a stack whose source type has no port", async () => {
    const w = world();
    const result = await w.scheduler.submit({
      stack: { ...w.stack, source: { ...GITHUB, type: "other" } },
      kind: "plan",
      requester: ALICE,
      timeoutMs: 60_000,
      ref: "refs/heads/main",
    });
    expect(result).toMatchObject({
      ok: false,
      reason: "invalid",
      issues: [{ path: "source.type" }],
    });
  });
});
