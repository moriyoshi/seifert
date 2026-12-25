import { readdir, readFile } from "node:fs/promises";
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
  evaluationPolicySchema,
  evaluationSetDigest,
  managedReviewerId,
  newAttemptKey,
  parseEvalSet,
  type ReviewOutcome,
  reviewerConfigDigest,
  reviewerSettingsSchema,
  runReviewerEvaluation,
  type TokenSigner,
  type VerdictKeys,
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
  const receiver = await verdictReceiver(
    name,
    settings.data.verdictKeys,
    options.listen ?? { host: "127.0.0.1", port: 0 },
  );
  const callbackBase = (options.callbackUrl ?? receiver.origin).replace(
    /\/+$/,
    "",
  );
  const waitMs = options.timeoutMs ?? managed.timeoutMs;
  try {
    return await runReviewerEvaluation({
      cases: options.cases,
      policy,
      reviewerConfig: await reviewerConfigDigest(
        selection.manifest.id,
        selection.config,
      ),
      now: options.now,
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
