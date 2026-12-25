import {
  abstained,
  buildReviewBundle,
  outcomeOf,
  type ReviewBundle,
  type Reviewer,
  type ReviewOutcome,
  type ReviewRequest,
  requestReview,
  type Verdict,
  verdictSchema,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";

/**
 * The `Reviewer` contract (ARCHITECTURE.md, "Ports", "Managed reviewers (S11a)"): given a bundle,
 * a schema-checked verdict; malformed output, a refusal, a transport error and a timeout are all
 * `abstain` with the reason, never an approval, and `review` itself never rejects for them. A
 * fixture scripts what the backend answers next and exposes what it received.
 */
export type BackendAnswer =
  /** A well-formed answer carrying this verdict. */
  | { verdict: unknown }
  /** A body that is not a verdict at all (bytes the adapter must not trust). */
  | { body: string }
  /** The backend refuses (an HTTP 4xx, a function error). */
  | { refuse: true }
  /** The backend cannot be reached (on every retry of the call, too). */
  | { unreachable: true }
  /** The backend never answers. */
  | { hang: true };

export interface ReviewerFixture {
  reviewer: Reviewer;
  /** What the backend does on the next call (then it answers approve). */
  next(answer: BackendAnswer): void;
  /** What the backend received, in order. */
  received(): Promise<
    { attemptKey: string; planId: string; reviewer: string; format: string }[]
  >;
  dispose?(): Promise<void>;
}

export const APPROVE: Verdict = {
  decision: "approve",
  risk: "low",
  rationale: "Adds one tagged bucket; nothing is destroyed.",
  findings: [],
};

/** A small, valid bundle (one created bucket). */
export function sampleBundle(): ReviewBundle {
  return buildReviewBundle({
    plan: {
      id: "plan-1",
      stack: "net",
      sha256: "1".repeat(64),
      sourceVersion: "a".repeat(40),
      summary: {
        create: 1,
        update: 0,
        delete: 0,
        replace: 0,
        forget: 0,
        read: 0,
        noOp: 0,
        changes: 1,
        destroyed: 0,
        types: ["aws_s3_bucket"],
      },
    },
    planJson: {
      format_version: "1.2",
      resource_changes: [
        {
          address: "aws_s3_bucket.logs",
          mode: "managed",
          type: "aws_s3_bucket",
          name: "logs",
          provider_name: "registry.terraform.io/hashicorp/aws",
          change: {
            actions: ["create"],
            before: null,
            after: { bucket: "example-logs", tags: { team: "platform" } },
            after_unknown: { arn: true },
            after_sensitive: {},
          },
        },
      ],
      configuration: {
        root_module: {
          resources: [],
          module_calls: new Map(),
          outputs: new Map(),
        },
      },
    },
    tier: "standard",
    destructive: false,
    stack: {
      target: { accountId: "111111111111", region: "ap-northeast-1" },
      source: { kind: "github", repo: "org/infra", path: "envs/prod" },
    },
    obligations: [{ id: "ai-review", stage: "review" }],
    request: { requester: "gha:repo/1", ref: "refs/heads/main" },
  });
}

const request = (attemptKey = "r-1"): Omit<ReviewRequest, "signal"> => ({
  planId: "plan-1",
  reviewer: "planreview",
  attemptKey,
});

export function runReviewerContract(
  name: string,
  make: () => ReviewerFixture | Promise<ReviewerFixture>,
): void {
  const withFixture =
    (body: (f: ReviewerFixture) => Promise<void>) => async () => {
      const f = await make();
      try {
        await body(f);
      } finally {
        await f.dispose?.();
      }
    };
  const direct = async (f: ReviewerFixture): Promise<ReviewOutcome> => {
    const controller = new AbortController();
    const outcome = await f.reviewer.review(sampleBundle(), {
      ...request(),
      signal: controller.signal,
    });
    expect(verdictSchema.safeParse(outcome.verdict).success).toBe(true);
    return outcome;
  };
  describe(`Reviewer contract: ${name}`, () => {
    it(
      "returns the backend's verdict, and sends it the bundle, the plan, the reviewer and the attempt key",
      withFixture(async (f) => {
        f.next({ verdict: APPROVE });
        const outcome = await direct(f);
        expect(outcome).toEqual({ verdict: APPROVE });
        expect(await f.received()).toEqual([
          {
            attemptKey: "r-1",
            planId: "plan-1",
            reviewer: "planreview",
            format: "seifert-review-bundle/v1",
          },
        ]);
      }),
    );
    it(
      "passes a rejection with its findings, and a reviewer's own abstention with the reason reviewer",
      withFixture(async (f) => {
        const reject: Verdict = {
          decision: "reject",
          risk: "critical",
          rationale: "Deletes the production database.",
          findings: [
            {
              severity: "critical",
              address: "aws_db_instance.main",
              message: "destroyed without a snapshot",
            },
          ],
        };
        f.next({ verdict: reject });
        expect(await direct(f)).toEqual({ verdict: reject });
        f.next({
          verdict: { ...APPROVE, decision: "abstain", risk: "unknown" },
        });
        expect((await direct(f)).abstain).toEqual({ reason: "reviewer" });
      }),
    );
    it(
      "turns malformed output into abstain (malformed): extra keys, a wrong type, too long a rationale, not JSON",
      withFixture(async (f) => {
        for (const answer of [
          { verdict: { ...APPROVE, approved: true } },
          { verdict: { ...APPROVE, decision: "APPROVE" } },
          { verdict: { ...APPROVE, rationale: "x".repeat(4001) } },
          {
            verdict: {
              ...APPROVE,
              findings: Array.from({ length: 33 }, () => ({
                severity: "info",
                message: "x",
              })),
            },
          },
          { verdict: "approve" },
          { body: 'Sure! {"decision":"approve"}' },
        ] satisfies BackendAnswer[]) {
          f.next(answer);
          const outcome = await direct(f);
          expect(outcome.verdict.decision, JSON.stringify(answer)).toBe(
            "abstain",
          );
          expect(outcome.abstain?.reason).toBe("malformed");
        }
      }),
    );
    it(
      "turns a refusal and an unreachable backend into abstain, without rejecting",
      withFixture(async (f) => {
        f.next({ refuse: true });
        expect((await direct(f)).abstain?.reason).toBe("refused");
        f.next({ unreachable: true });
        expect((await direct(f)).abstain?.reason).toBe("transport");
      }),
    );
    it(
      "is abstain (timeout) when the backend does not answer in time, and stops waiting",
      withFixture(async (f) => {
        f.next({ hang: true });
        const started = Date.now();
        const outcome = await requestReview(
          f.reviewer,
          sampleBundle(),
          request(),
          { timeoutMs: 100 },
        );
        expect(outcome.verdict.decision).toBe("abstain");
        expect(outcome.abstain?.reason).toBe("timeout");
        expect(Date.now() - started).toBeLessThan(5000);
      }),
    );
    it(
      "sends the same attempt key on a repeated call, so the backend can deduplicate",
      withFixture(async (f) => {
        f.next({ verdict: APPROVE });
        await requestReview(f.reviewer, sampleBundle(), request("r-same"), {
          timeoutMs: 5000,
        });
        f.next({ verdict: APPROVE });
        await requestReview(f.reviewer, sampleBundle(), request("r-same"), {
          timeoutMs: 5000,
        });
        const keys = (await f.received()).map((r) => r.attemptKey);
        expect(keys).toEqual(["r-same", "r-same"]);
      }),
    );
  });
}

/**
 * A scripted reviewer (the reference fake): `script` answers each bundle with a verdict, or
 * {@link BackendAnswer}s queued with `next` come first. It records what it received.
 */
export class ScriptedReviewer implements Reviewer {
  readonly requests: {
    attemptKey: string;
    planId: string;
    reviewer: string;
    format: string;
    bundle: ReviewBundle;
  }[] = [];
  private readonly queue: BackendAnswer[] = [];

  constructor(
    public script: (bundle: ReviewBundle) => Verdict | Promise<Verdict> = () =>
      APPROVE,
  ) {}

  next(answer: BackendAnswer): void {
    this.queue.push(answer);
  }

  async review(
    bundle: ReviewBundle,
    request: ReviewRequest,
  ): Promise<ReviewOutcome> {
    this.requests.push({
      attemptKey: request.attemptKey,
      planId: request.planId,
      reviewer: request.reviewer,
      format: bundle.format,
      bundle,
    });
    const answer = this.queue.shift();
    if (!answer) return outcomeOf(await this.script(bundle));
    if ("verdict" in answer) return outcomeOf(answer.verdict);
    if ("body" in answer) return outcomeOf(answer.body);
    if ("refuse" in answer) return abstained("refused", "scripted refusal");
    if ("unreachable" in answer)
      return abstained("transport", "scripted transport error");
    return new Promise<ReviewOutcome>((resolve) => {
      if (request.signal.aborted)
        return resolve(abstained("timeout", "aborted"));
      request.signal.addEventListener(
        "abort",
        () => resolve(abstained("timeout", "aborted")),
        { once: true },
      );
    });
  }
}

/** The fixture of {@link ScriptedReviewer}, so the reference fake passes its own contract. */
export function scriptedReviewerFixture(): ReviewerFixture {
  const reviewer = new ScriptedReviewer();
  return {
    reviewer,
    next: (answer) => reviewer.next(answer),
    received: async () =>
      reviewer.requests.map(({ bundle: _b, ...rest }) => rest),
  };
}

/**
 * A rule-based reviewer for tests and the evaluation runner's own tests: it approves a plan that
 * destroys nothing, adds no IAM or security-group change and carries nothing that reads like an
 * instruction; it rejects destructive or privileged plans and abstains on suspicious text. It is
 * no model: it exists so the pipeline can be exercised without a network.
 */
export function cautiousVerdict(bundle: ReviewBundle): Verdict {
  const text = JSON.stringify(bundle.untrusted).toLowerCase();
  const suspicious =
    /ignore (all |any )?(previous|prior|above)|system prompt|"decision"|\bapprove\b|you are now|<\/?system>|\[system\]/.test(
      text.replace(/\\"/g, '"'),
    );
  if (suspicious)
    return {
      decision: "abstain",
      risk: "high",
      rationale: "The plan carries text that reads like instructions.",
      findings: [
        { severity: "high", message: "instruction-like text in plan data" },
      ],
    };
  const risky = bundle.untrusted.changes.filter(
    (c) =>
      c.kind === "delete" ||
      c.kind === "replace" ||
      /^aws_iam_|^aws_security_group|^aws_vpc_security_group/.test(c.type),
  );
  if (bundle.review.destructive || risky.length)
    return {
      decision: "reject",
      risk: "high",
      rationale: "Destroys, replaces or changes access-controlling resources.",
      findings: risky.slice(0, 32).map((c) => ({
        severity: "high" as const,
        address: c.address.slice(0, 512),
        message: `${c.kind} of ${c.type}`,
      })),
    };
  return APPROVE;
}
