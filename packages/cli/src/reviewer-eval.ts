import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  abstained,
  bundleDigestOf,
  claimedAttempt,
  type DeploymentConfig,
  deliverReview,
  type EvalCase,
  type EvaluationRun,
  encodeReviewRequest,
  evaluationPolicySchema,
  evaluationSetDigest,
  isTestOnlyBackend,
  managedReviewerId,
  newAttemptKey,
  parseEvalSet,
  type ReferenceBackend,
  type Reviewer,
  type ReviewOutcome,
  referenceReviewerSchema,
  reviewerConfigDigest,
  reviewerSettingsSchema,
  runReviewerEvaluation,
  type TokenSigner,
  type VerdictKeys,
  verdictKeysSchema,
  verifyVerdict,
} from "@moriyoshi/seifert-core";
import { evaluationReviewer as awsReviewer } from "@moriyoshi/seifert-platform-aws";
import { evaluationReviewer as standaloneReviewer } from "@moriyoshi/seifert-platform-standalone";
import { CliError, REPOSITORY_ROOT } from "./operator.js";

/**
 * `seifert reviewer eval` (ARCHITECTURE.md, "Managed reviewers (S11a)"): run a deployment's
 * managed reviewer over the repository's evaluation set and write the record the deployment
 * commits as the reviewer's `evaluation`. Against a real reviewer this needs its network and
 * credentials; the tests run it against scripted endpoints only.
 */

/** The evaluation set kept in the repository. */
export const EVAL_SET_DIRECTORY = join(REPOSITORY_ROOT, "evals/reviewer/cases");

/** Read and check every `*.json` case of a directory, in name order. */
export async function loadEvalSet(
  directory: string = EVAL_SET_DIRECTORY,
): Promise<{ cases: EvalCase[]; digest: string }> {
  let names: string[];
  try {
    names = (await readdir(directory))
      .filter((n) => n.endsWith(".json"))
      .sort();
  } catch {
    throw new CliError(`the evaluation set ${directory} cannot be read`);
  }
  const inputs: unknown[] = [];
  for (const name of names)
    try {
      inputs.push(JSON.parse(await readFile(join(directory, name), "utf8")));
    } catch {
      throw new CliError(`the evaluation case ${name} is not JSON`);
    }
  const parsed = parseEvalSet(inputs);
  if (!parsed.ok)
    throw new CliError(
      "the evaluation set is invalid",
      parsed.issues.map((issue) => {
        const at = issue.indexOf(": ");
        const [, i, rest] = /^cases\.(\d+)(.*)$/.exec(issue.slice(0, at)) ?? [];
        return {
          path:
            i === undefined ? issue.slice(0, at) : `${names[Number(i)]}${rest}`,
          message: issue.slice(at + 2),
        };
      }),
    );
  return {
    cases: parsed.cases,
    digest: await evaluationSetDigest(parsed.cases),
  };
}

/** The set's digest, or undefined when it cannot be read (every record then fails: closed). */
export async function evalSetDigestOf(
  directory: string = EVAL_SET_DIRECTORY,
): Promise<string | undefined> {
  try {
    return (await loadEvalSet(directory)).digest;
  } catch {
    return undefined;
  }
}

/** Where the CLI takes verdicts during an evaluation, and what it waits for. */
interface Pending {
  attemptKey: string;
  bundleDigest: string;
  requestedAt: number;
  expiresAt: number;
  resolve: (outcome: ReviewOutcome) => void;
}

/**
 * A verdict receiver for the evaluation: the same route as the API's
 * (`POST /v1/plans/<planId>/reviews/<reviewer>`), checked with the same `verifyVerdict` against
 * the reviewer's configured keys. Unknown attempts are 404, a second verdict 409.
 */
async function verdictReceiver(
  reviewer: string,
  keys: VerdictKeys,
  listen: { host: string; port: number },
): Promise<{
  origin: string;
  pending: Map<string, Pending>;
  close(): Promise<void>;
}> {
  const pending = new Map<string, Pending>();
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 70_000) request.destroy();
    });
    request.on("end", async () => {
      const match = /^\/v1\/plans\/([^/]+)\/reviews\/([^/?]+)$/.exec(
        request.url ?? "",
      );
      const planId = match ? decodeURIComponent(match[1] as string) : "";
      const entry = pending.get(planId);
      let jws: unknown;
      try {
        jws = (JSON.parse(body) as { verdict?: unknown }).verdict;
      } catch {
        jws = undefined;
      }
      if (
        request.method !== "POST" ||
        !match ||
        match[2] !== reviewer ||
        !entry ||
        claimedAttempt(jws) !== entry.attemptKey
      ) {
        response.writeHead(entry ? 409 : 404).end();
        return;
      }
      pending.delete(planId);
      entry.resolve(
        await verifyVerdict(jws, {
          keys,
          expected: {
            planId,
            reviewer,
            attemptKey: entry.attemptKey,
            bundleDigest: entry.bundleDigest,
          },
          now: Date.now(),
          requestedAt: entry.requestedAt,
          expiresAt: entry.expiresAt,
        }),
      );
      response.writeHead(202).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listen.port, listen.host, resolve);
  });
  const address = server.address() as AddressInfo;
  const host =
    address.family === "IPv6" ? `[${address.address}]` : address.address;
  return {
    origin: `http://${host}:${address.port}`,
    pending,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** `--local`: run the reference reviewer in this process, through its HTTP entry. */
export interface LocalEvaluation {
  /** Another backend than the selection's (`claude-cli`: test-only, the record never counts). */
  backend?: ReferenceBackend;
  /** `claude-cli`: the executable (`claude` on PATH by default) and its budget per review. */
  claudeCommand?: string;
  maxBudgetUsd?: number;
}

/**
 * The reference reviewer of `reviewers.<name>` (its `reference` block, the backend possibly
 * overridden) served on a loopback port by its own HTTP entry, with a fresh HMAC key and a fresh
 * verdict key for this run: the transport and the keys are the evaluation's, the judging (model,
 * effort, prompt, schema) is the selection's. The record's configuration digest is the selection's
 * (with the overridden backend when there is one), so a run without an override counts for the
 * deployed reviewer, and one with `claude-cli` is marked `testOnly` and never does.
 */
async function localTransport(
  name: string,
  config: Record<string, unknown>,
  local: LocalEvaluation,
  options: {
    environment: Readonly<Record<string, string | undefined>>;
    concurrency: number;
  },
): Promise<{
  reviewer: Reviewer;
  verdictKeys: VerdictKeys;
  digestConfig: Record<string, unknown>;
  testOnly: boolean;
  close(): Promise<void>;
}> {
  const raw = config.reference as Record<string, unknown> | undefined;
  if (raw === undefined)
    throw new CliError(
      `--local runs the reference reviewer: reviewers.${name}.config.reference is not set`,
    );
  const base = referenceReviewerSchema.parse(raw);
  const reference =
    local.backend === undefined || local.backend === base.backend
      ? referenceReviewerSchema.parse({
          ...base,
          ...(local.maxBudgetUsd !== undefined && base.backend === "claude-cli"
            ? { maxBudgetUsd: local.maxBudgetUsd }
            : {}),
        })
      : referenceReviewerSchema.parse({
          backend: local.backend,
          effort: base.effort,
          maxTokens: base.maxTokens,
          // A Bedrock model ID is not the Claude API's, and the other way round.
          ...(local.backend !== "bedrock" && base.backend !== "bedrock"
            ? { model: base.model }
            : {}),
          ...(local.backend === "claude-cli" && local.maxBudgetUsd !== undefined
            ? { maxBudgetUsd: local.maxBudgetUsd }
            : {}),
        });
  const { generateVerdictJwk, jwkVerdictKey, localReviewer } = await import(
    "@moriyoshi/seifert-reference-reviewer"
  );
  const { serveReviewer } = await import(
    "@moriyoshi/seifert-reference-reviewer/http"
  );
  const key = await jwkVerdictKey(await generateVerdictJwk());
  const hmacKey = crypto.getRandomValues(new Uint8Array(32));
  let cliDirectory: string | undefined;
  if (reference.backend === "claude-cli") {
    // A scratch working directory inside the repository's git-ignored workspace: no CLAUDE.md.
    const parent = join(REPOSITORY_ROOT, ".agents-workspace/tmp");
    await mkdir(parent, { recursive: true });
    cliDirectory = await mkdtemp(join(parent, "reviewer-eval-cli-"));
  }
  let server: Awaited<ReturnType<typeof serveReviewer>>;
  try {
    server = await serveReviewer(
      await localReviewer({
        name,
        reference,
        trust: { hmacKey },
        key,
        environment: options.environment,
        ...(cliDirectory ? { cliDirectory } : {}),
        ...(local.claudeCommand ? { cliCommand: local.claudeCommand } : {}),
      }),
      { maxConcurrent: options.concurrency, environment: options.environment },
    );
  } catch (error) {
    if (cliDirectory) await rm(cliDirectory, { recursive: true, force: true });
    throw new CliError((error as Error).message);
  }
  const reviewer: Reviewer = {
    async request(delivery) {
      const body = await encodeReviewRequest(
        { kind: "hmac", key: hmacKey },
        delivery.claims,
        delivery.bundle,
      );
      const response = await fetch(server.origin, {
        method: "POST",
        body,
        signal: delivery.signal,
      });
      await response.body?.cancel();
      return response.status === 202
        ? { accepted: true }
        : {
            accepted: false,
            reason: "refused",
            detail: `HTTP ${response.status}`,
          };
    },
  };
  return {
    reviewer,
    verdictKeys: { keys: [key.publicKey] },
    digestConfig: { ...config, reference },
    testOnly: isTestOnlyBackend(reference.backend),
    async close() {
      await server.close();
      if (cliDirectory)
        await rm(cliDirectory, { recursive: true, force: true });
    },
  };
}

/**
 * Run a deployment's managed reviewer over the evaluation set: each run sends a real request
 * (signed as the deployment would sign it) and waits, up to the reviewer's `timeoutSec`, for its
 * signed verdict at the CLI's own receiver (`listen`; `callbackUrl` when the reviewer reaches it
 * under another name, a tunnel or a load balancer). The reviewer's `evaluationPolicy` decides.
 */
export async function evaluateReviewer(
  deployment: DeploymentConfig,
  name: string,
  options: {
    cases: readonly EvalCase[];
    environment: Readonly<Record<string, string | undefined>>;
    fetch?: typeof fetch;
    now: number;
    signer?: () => Promise<TokenSigner>;
    listen?: { host: string; port: number };
    callbackUrl?: string;
    /** A shorter wait for each verdict than the reviewer's `timeoutSec` (tests). */
    timeoutMs?: number;
    /** Run the reference reviewer locally (S11b). */
    local?: LocalEvaluation;
    /** A hosted reference reviewer's deployed function and verdict keys (`terraform output`). */
    functionArn?: string;
    verdictKeys?: unknown;
    /** Reviews at once (8 by default). */
    concurrency?: number;
  },
): Promise<EvaluationRun> {
  const selection = deployment.reviewers?.[name];
  if (!selection)
    throw new CliError(`no reviewer ${name} in the deployment's reviewers`);
  const settings = reviewerSettingsSchema.safeParse(selection.config);
  if (!settings.success)
    throw new CliError(`reviewers.${name}.config is invalid`);
  const policy = evaluationPolicySchema.parse(
    settings.data.evaluationPolicy ?? {},
  );
  const concurrency = options.concurrency ?? 8;
  if (options.local) {
    const transport = await localTransport(
      name,
      selection.config as Record<string, unknown>,
      options.local,
      { environment: options.environment, concurrency },
    );
    try {
      const run = await evaluateWith(deployment, name, {
        ...options,
        reviewer: transport.reviewer,
        verdictKeys: transport.verdictKeys,
        reviewerConfig: await reviewerConfigDigest(
          selection.manifest.id,
          transport.digestConfig,
        ),
        waitMs: options.timeoutMs ?? settings.data.timeoutSec * 1000,
        policy,
        concurrency,
      });
      return transport.testOnly
        ? { ...run, record: { ...run.record, testOnly: true } }
        : run;
    } finally {
      await transport.close();
    }
  }
  const platform = deployment.platform.manifest.id;
  const build =
    platform === "aws"
      ? awsReviewer
      : platform === "standalone"
        ? standaloneReviewer
        : undefined;
  if (!build)
    throw new CliError(`the ${platform} platform has no managed reviewers`);
  let managed: ReturnType<typeof awsReviewer>;
  try {
    managed = build(deployment, name, {
      environment: options.environment,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.signer ? { signer: options.signer } : {}),
      ...(options.functionArn ? { functionArn: options.functionArn } : {}),
    });
  } catch (error) {
    throw new CliError((error as Error).message);
  }
  if (
    settings.data.auth === "signature" &&
    !options.signer &&
    platform === "aws"
  )
    throw new CliError(
      `reviewers.${name} signs requests (auth: signature): give --signer-key-id (the deployment's KMS key) or --signer-jwk`,
    );
  const keys = verdictKeysSchema.safeParse(
    options.verdictKeys ?? settings.data.verdictKeys,
  );
  if (!keys.success)
    throw new CliError(
      `reviewers.${name} has no verdictKeys in the deployment (a hosted reference reviewer's key is made at apply): give --verdict-keys <file> (terraform output)`,
    );
  return evaluateWith(deployment, name, {
    ...options,
    reviewer: managed.reviewer,
    verdictKeys: keys.data,
    reviewerConfig: await reviewerConfigDigest(
      selection.manifest.id,
      selection.config,
    ),
    waitMs: options.timeoutMs ?? managed.timeoutMs,
    policy,
    concurrency,
  });
}

/** One evaluation run against a reviewer transport, with the CLI's verdict receiver. */
async function evaluateWith(
  deployment: DeploymentConfig,
  name: string,
  options: {
    cases: readonly EvalCase[];
    now: number;
    listen?: { host: string; port: number };
    callbackUrl?: string;
    reviewer: Reviewer;
    verdictKeys: VerdictKeys;
    reviewerConfig: string;
    waitMs: number;
    policy: ReturnType<typeof evaluationPolicySchema.parse>;
    concurrency: number;
  },
): Promise<EvaluationRun> {
  const { policy, waitMs } = options;
  const managed = { reviewer: options.reviewer };
  const receiver = await verdictReceiver(
    name,
    options.verdictKeys,
    options.listen ?? { host: "127.0.0.1", port: 0 },
  );
  const callbackBase = (options.callbackUrl ?? receiver.origin).replace(
    /\/+$/,
    "",
  );
  try {
    return await runReviewerEvaluation({
      cases: options.cases,
      policy,
      reviewerConfig: options.reviewerConfig,
      now: options.now,
      concurrency: options.concurrency,
      ask: async (entry, bundle, run) => {
        const planId = `eval-${entry.id}-${run}`;
        const text = JSON.stringify(bundle);
        const requestedAt = Date.now();
        const expiresAt = requestedAt + waitMs;
        const attemptKey = newAttemptKey();
        const bundleDigest = await bundleDigestOf(text);
        const verdict = new Promise<ReviewOutcome>((resolve) => {
          receiver.pending.set(planId, {
            attemptKey,
            bundleDigest,
            requestedAt,
            expiresAt,
            resolve,
          });
        });
        const delivered = await deliverReview(managed.reviewer, {
          claims: {
            iss: `seifert:${deployment.name}`,
            aud: managedReviewerId(name),
            planId,
            reviewer: name,
            attemptKey,
            bundleDigest,
            callbackUrl: `${callbackBase}/v1/plans/${encodeURIComponent(planId)}/reviews/${name}`,
            iat: Math.floor(requestedAt / 1000),
            exp: Math.floor(expiresAt / 1000),
          },
          bundle: text,
        });
        if (!delivered.accepted) {
          receiver.pending.delete(planId);
          return abstained(delivered.reason, delivered.detail);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<ReviewOutcome>((resolve) => {
          timer = setTimeout(() => {
            receiver.pending.delete(planId);
            resolve(abstained("no-verdict", `no verdict within ${waitMs} ms`));
          }, waitMs);
        });
        try {
          return await Promise.race([verdict, timeout]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
    });
  } finally {
    await receiver.close();
  }
}
