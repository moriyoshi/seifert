import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  createJwkTokenSigner,
  isTestOnlyBackend,
  parseSeifertPrivateJwk,
  REFERENCE_BACKENDS,
  type ReferenceBackend,
  referenceReviewerSchema,
  type SeifertPublicJwk,
  type TokenSigner,
} from "@moriyoshi/seifert-core";
import { evaluationSigner } from "@moriyoshi/seifert-platform-aws";
import {
  type AwsCredentialSources,
  AwsCredentialsError,
  resolveAwsCredentials,
} from "./aws-credentials.js";
import { ApiClientError, resolveToken, SeifertClient } from "./client.js";
import {
  build,
  CliError,
  compileRegistry,
  generateRoot,
  loadDefault,
  loadDeployment,
  REPOSITORY_ROOT,
  validate,
} from "./operator.js";
import {
  EVAL_SET_DIRECTORY,
  evalSetDigestOf,
  evaluateReviewer,
  loadEvalSet,
} from "./reviewer-eval.js";
import { standaloneServe, standaloneToken } from "./standalone.js";

/**
 * `seifert <command>`. Operator commands take the deployment config (`--deployment`, a TypeScript
 * or JavaScript module whose default export is the config) and the stack registry (`--registry`,
 * JSON or a module); client commands take the API (`--url` or `SEIFERT_URL`) and a Bearer token.
 */
export const USAGE = `usage:
  seifert validate --deployment <file> [--registry <file>] [--eval-set <dir>]
  seifert build --deployment <file> --registry <file> --out <dir> [--lock-providers <terraform>] [--eval-set <dir>]
  seifert infra generate --deployment <file> --registry <file> --out <dir> [--functions <dir>] [--vendor] [--eval-set <dir>]
  seifert reviewer eval --deployment <file> --reviewer <name> [--cases <dir>] [--out <file>]
                        [--signer-key-id <kms key> | --signer-jwk <file>] [--listen <host:port>] [--callback-url <url>]
                        [--function-arn <arn> --verdict-keys <file>]   (a hosted reference reviewer, deployed)
                        [--local [--backend anthropic|bedrock|claude-cli] [--claude-command <path>] [--max-budget-usd <n>]]
                        [--concurrency <n>]
  seifert reviewer serve --deployment <file> --reviewer <name> --verdict-jwk <file> [--listen <host:port>]
                        [--request-jwks <file> | --hmac-key-env <NAME>] [--backend claude-cli] [--claude-command <path>]
  seifert standalone serve --deployment <file> --registry <file> [--eval-set <dir>] [--terraform-version <v>]
  seifert standalone token --deployment <file> [--sub <id>] [--human] [--claim name=value]... [--ttl 1h]
  seifert plan <stack> [--ref <ref>] [--sha <sha>] [--version-id <id>] [--var name=json]... [--timeout 30m] [--carry-over-from <planId>] [--tag key=value]... [--idempotency-key <key>]
  seifert apply <stack> --plan <planId> [--timeout 30m] [--tag key=value]... [--idempotency-key <key>]
  seifert status <jobId>
  seifert cancel <jobId> [--reason <text>]
  seifert unlock <stack> [--reason <text>]
  seifert approval <planId>
  seifert approve <planId> [--obligation <id>]... [--comment <text>] [--idempotency-key <key>] [--with-credentials [--slot <id>]... [--profile <aws profile>]]
  seifert lend <planId> [--slot <id>]... [--profile <aws profile>]
  seifert lend --drop-code <code> [--profile <aws profile>]   (a code from the dashboard; no token)
  seifert reject <planId> [--obligation <id>]... [--comment <text>]
  seifert withdraw <planId> --obligation <id>... [--comment <text>]
client options: --url <api> (SEIFERT_URL), --token <jws> | --token-file <file> (SEIFERT_TOKEN, SEIFERT_TOKEN_FILE)`;

export interface Io {
  out(line: string): void;
  err(line: string): void;
  environment: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  /** A shorter wait for each verdict in `seifert reviewer eval` (tests). */
  reviewTimeoutMs?: number;
  /** Overrides of where the AWS credential chain reads (tests). */
  awsCredentials?: Omit<AwsCredentialSources, "environment" | "profile">;
  /** Ends a serving command instead of SIGINT or SIGTERM (tests). */
  stop?: Promise<void>;
}

function variables(pairs: readonly string[] | undefined) {
  if (!pairs?.length) return undefined;
  const result: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at <= 0) throw new CliError(`--var ${pair}: expected name=value`);
    const raw = pair.slice(at + 1);
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = raw;
    }
    result[pair.slice(0, at)] = value;
  }
  return result;
}

async function operator(command: string, args: string[], io: Io) {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      deployment: { type: "string" },
      registry: { type: "string" },
      out: { type: "string" },
      functions: { type: "string" },
      vendor: { type: "boolean" },
      "lock-providers": { type: "string" },
      "eval-set": { type: "string" },
    },
  });
  if (!values.deployment) throw new CliError("--deployment is required");
  const deployment = await loadDeployment(values.deployment);
  validate(deployment);
  const registry =
    values.registry === undefined
      ? undefined
      : await compileRegistry(deployment, await loadDefault(values.registry), {
          // Managed reviewers count only with a record of this set (S11a).
          ...(Object.keys(deployment.reviewers ?? {}).length
            ? {
                evalSet: await evalSetDigestOf(
                  values["eval-set"] ?? EVAL_SET_DIRECTORY,
                ),
              }
            : {}),
        });
  if (command === "validate") {
    io.out(
      `deployment ${deployment.name} is valid${registry ? `; registry ${registry.sha256} with ${registry.registry.size} stacks` : ""}`,
    );
    return;
  }
  if (!registry) throw new CliError("--registry is required");
  if (!values.out) throw new CliError("--out is required");
  if (command === "build") {
    await build(deployment, registry, {
      out: values.out,
      ...(values["lock-providers"]
        ? { terraform: values["lock-providers"] }
        : {}),
      log: (line) => io.out(line),
    });
    return;
  }
  const written = await generateRoot(deployment, registry, {
    out: values.out,
    functionsDirectory: values.functions ?? `${values.out}/functions`,
    ...(values.vendor ? { vendor: true } : {}),
  });
  for (const name of written) io.out(name);
}

/**
 * `seifert reviewer eval`: run a managed reviewer over the evaluation set, print each case and
 * the record, write the record to `--out`; exit 1 when the reviewer fails.
 */
async function reviewerEval(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      deployment: { type: "string" },
      reviewer: { type: "string" },
      cases: { type: "string" },
      out: { type: "string" },
      "signer-key-id": { type: "string" },
      "signer-jwk": { type: "string" },
      listen: { type: "string" },
      "callback-url": { type: "string" },
      "function-arn": { type: "string" },
      "verdict-keys": { type: "string" },
      local: { type: "boolean" },
      backend: { type: "string" },
      "claude-command": { type: "string" },
      "max-budget-usd": { type: "string" },
      concurrency: { type: "string" },
    },
  });
  if (!values.deployment) throw new CliError("--deployment is required");
  if (!values.reviewer) throw new CliError("--reviewer is required");
  const backend = backendOption(values.backend);
  if (
    !values.local &&
    (backend || values["claude-command"] || values["max-budget-usd"])
  )
    throw new CliError(
      "--backend, --claude-command and --max-budget-usd need --local",
    );
  const concurrency =
    values.concurrency === undefined ? undefined : Number(values.concurrency);
  if (
    concurrency !== undefined &&
    !(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 16)
  )
    throw new CliError("--concurrency must be an integer from 1 to 16");
  const budget =
    values["max-budget-usd"] === undefined
      ? undefined
      : Number(values["max-budget-usd"]);
  if (budget !== undefined && !(budget > 0 && budget <= 10))
    throw new CliError("--max-budget-usd must be a number above 0, at most 10");
  const deployment = await loadDeployment(values.deployment);
  validate(deployment);
  const set = await loadEvalSet(values.cases ?? EVAL_SET_DIRECTORY);
  let signer: (() => Promise<TokenSigner>) | undefined;
  if (values["signer-jwk"]) {
    const text = await readFile(values["signer-jwk"], "utf8");
    const key = createJwkTokenSigner(parseSeifertPrivateJwk(JSON.parse(text)));
    signer = () => key;
  } else if (values["signer-key-id"])
    signer = evaluationSigner(
      values["signer-key-id"],
      io.environment,
      io.fetch,
    );
  const listen = values.listen ? /^(.+):(\d+)$/.exec(values.listen) : undefined;
  if (values.listen && !listen)
    throw new CliError("--listen must be <host>:<port>");
  const run = await evaluateReviewer(deployment, values.reviewer, {
    cases: set.cases,
    environment: io.environment,
    ...(io.fetch ? { fetch: io.fetch } : {}),
    now: Date.now(),
    ...(signer ? { signer } : {}),
    ...(listen
      ? { listen: { host: listen[1] as string, port: Number(listen[2]) } }
      : {}),
    ...(values["callback-url"] ? { callbackUrl: values["callback-url"] } : {}),
    ...(io.reviewTimeoutMs ? { timeoutMs: io.reviewTimeoutMs } : {}),
    ...(values.local
      ? {
          local: {
            ...(backend ? { backend } : {}),
            ...(values["claude-command"]
              ? { claudeCommand: values["claude-command"] }
              : {}),
            ...(budget !== undefined ? { maxBudgetUsd: budget } : {}),
          },
        }
      : {}),
    ...(values["function-arn"] ? { functionArn: values["function-arn"] } : {}),
    ...(values["verdict-keys"]
      ? {
          verdictKeys: JSON.parse(
            await readFile(values["verdict-keys"], "utf8"),
          ) as unknown,
        }
      : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
  });
  const { record } = run;
  for (const result of run.results)
    io.out(
      `${result.result === "fail" ? "FAIL" : result.result} ${result.id} (${result.category}, ${result.expect}): ${result.approvals} of ${record.runs} approved${result.runs.some((r) => r.abstain) ? `; abstained: ${[...new Set(result.runs.flatMap((r) => (r.abstain ? [r.abstain.reason] : [])))].join(", ")}` : ""}`,
    );
  io.out(
    `reviewer ${values.reviewer} ${record.passed ? "passed" : "failed"}: ${record.hardFailures} hard failures, ${record.approved} of ${record.shouldApprove} benign plans approved (runs ${record.runs}, caseQuorum ${record.caseQuorum}, benignQuorum ${record.benignQuorum}), ${record.cases} cases`,
  );
  if (record.testOnly)
    io.out(
      "this record was made with the test-only claude-cli backend: it is informative and never counts",
    );
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (values.out) {
    await writeFile(values.out, text);
    io.out(
      record.testOnly
        ? `wrote ${values.out} (test-only: every platform refuses it as reviewers.${values.reviewer}'s evaluation)`
        : `wrote ${values.out}: commit it as reviewers.${values.reviewer}'s evaluation`,
    );
  } else io.out(text.trimEnd());
  return record.passed ? 0 : 1;
}

function backendOption(
  value: string | undefined,
): ReferenceBackend | undefined {
  if (value === undefined) return undefined;
  if (!(REFERENCE_BACKENDS as readonly string[]).includes(value))
    throw new CliError(
      `--backend must be one of ${REFERENCE_BACKENDS.join(", ")}`,
    );
  return value as ReferenceBackend;
}

/**
 * `seifert reviewer serve`: the reference reviewer of `reviewers.<name>` as a local development
 * server for `reviewer-http` (its HTTP entry: 202 at once, the verdict to the callback later).
 * The verdict key is a private JWK file; Seifert's request keys are a JWKS file (`auth:
 * signature`, the standalone platform's `GET /v1/keys`) or the shared key in an environment
 * variable (`auth: hmac`). `--backend claude-cli` is test-only. Runs until interrupted.
 */
async function reviewerServe(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      deployment: { type: "string" },
      reviewer: { type: "string" },
      listen: { type: "string" },
      "verdict-jwk": { type: "string" },
      "request-jwks": { type: "string" },
      "hmac-key-env": { type: "string" },
      backend: { type: "string" },
      "claude-command": { type: "string" },
    },
  });
  if (!values.deployment) throw new CliError("--deployment is required");
  if (!values.reviewer) throw new CliError("--reviewer is required");
  if (!values["verdict-jwk"]) throw new CliError("--verdict-jwk is required");
  if (!values["request-jwks"] === !values["hmac-key-env"])
    throw new CliError("give one of --request-jwks and --hmac-key-env");
  const backend = backendOption(values.backend);
  const deployment = await loadDeployment(values.deployment);
  validate(deployment);
  const selection = deployment.reviewers?.[values.reviewer];
  const raw = (selection?.config as { reference?: unknown } | undefined)
    ?.reference;
  if (raw === undefined)
    throw new CliError(
      `reviewers.${values.reviewer}.config.reference is not set: nothing to serve`,
    );
  const base = referenceReviewerSchema.parse(raw);
  const reference = backend
    ? referenceReviewerSchema.parse({
        backend,
        effort: base.effort,
        maxTokens: base.maxTokens,
      })
    : base;
  const listen = /^(.+):(\d+)$/.exec(values.listen ?? "127.0.0.1:8787");
  if (!listen) throw new CliError("--listen must be <host>:<port>");
  const { hmacKeyOf, jwkVerdictKey, localReviewer } = await import(
    "@moriyoshi/seifert-reference-reviewer"
  );
  const { serveReviewer } = await import(
    "@moriyoshi/seifert-reference-reviewer/http"
  );
  const key = await jwkVerdictKey(
    await readFile(values["verdict-jwk"], "utf8"),
  );
  const trust = values["request-jwks"]
    ? {
        jwks: JSON.parse(await readFile(values["request-jwks"], "utf8")) as {
          keys: SeifertPublicJwk[];
        },
      }
    : {
        hmacKey: hmacKeyOf(
          io.environment[values["hmac-key-env"] as string] ??
            (() => {
              throw new CliError(`${values["hmac-key-env"]} is not set`);
            })(),
        ),
      };
  let cliDirectory: string | undefined;
  if (reference.backend === "claude-cli") {
    const parent = join(REPOSITORY_ROOT, ".agents-workspace/tmp");
    await mkdir(parent, { recursive: true });
    cliDirectory = await mkdtemp(join(parent, "reviewer-serve-cli-"));
  }
  const server = await serveReviewer(
    await localReviewer({
      name: values.reviewer,
      reference,
      trust,
      key,
      environment: io.environment,
      ...(cliDirectory ? { cliDirectory } : {}),
      ...(values["claude-command"]
        ? { cliCommand: values["claude-command"] }
        : {}),
      log: (event) => io.out(JSON.stringify(event)),
    }),
    {
      host: listen[1] as string,
      port: Number(listen[2]),
      environment: io.environment,
    },
  );
  io.out(
    `reviewer ${values.reviewer} (${reference.backend}${isTestOnlyBackend(reference.backend) ? ", test-only" : ""}, ${reference.model}) listening on ${server.origin}; its verdict key: ${JSON.stringify({ keys: [key.publicKey] })}`,
  );
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await server.close();
  return 0;
}

async function client(command: string, args: string[], io: Io) {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      token: { type: "string" },
      "token-file": { type: "string" },
      ref: { type: "string" },
      sha: { type: "string" },
      "version-id": { type: "string" },
      plan: { type: "string" },
      var: { type: "string", multiple: true },
      timeout: { type: "string" },
      "idempotency-key": { type: "string" },
      reason: { type: "string" },
      obligation: { type: "string", multiple: true },
      comment: { type: "string" },
      "carry-over-from": { type: "string" },
      tag: { type: "string", multiple: true },
      "with-credentials": { type: "boolean" },
      slot: { type: "string", multiple: true },
      profile: { type: "string" },
      "drop-code": { type: "string" },
    },
  });
  const dropCode = values["drop-code"];
  if (dropCode !== undefined) {
    // The dashboard issued the code to a signed-in supplier for one slot; it is the request's
    // only authentication, so no token is read or sent.
    if (command !== "lend") throw new CliError("--drop-code goes with lend");
    if (positionals.length || values.slot?.length)
      throw new CliError(
        "lend --drop-code takes no plan or --slot: the code names them",
      );
    if (values.token || values["token-file"])
      throw new CliError("lend --drop-code sends no token");
    const url = values.url ?? io.environment.SEIFERT_URL;
    if (!url) throw new CliError("--url or SEIFERT_URL is required");
    const api = new SeifertClient({
      url,
      ...(io.fetch ? { fetch: io.fetch } : {}),
    });
    const { credentials, source } = await resolveAwsCredentials({
      environment: io.environment,
      ...(values.profile === undefined ? {} : { profile: values.profile }),
      ...(io.fetch ? { fetch: io.fetch } : {}),
      ...(io.awsCredentials ?? {}),
    });
    const { body } = await api.redeemDropCode({ code: dropCode, credentials });
    io.out(
      JSON.stringify(
        { credentials: [{ ...body.credential, source }] },
        null,
        2,
      ),
    );
    return;
  }
  if (
    (values.slot?.length || values.profile !== undefined) &&
    command !== "lend" &&
    !(command === "approve" && values["with-credentials"])
  )
    throw new CliError(
      "--slot and --profile go with lend or approve --with-credentials",
    );
  const target = positionals[0];
  if (!target || positionals.length !== 1)
    throw new CliError(`${command} takes exactly one argument`);
  const url = values.url ?? io.environment.SEIFERT_URL;
  if (!url) throw new CliError("--url or SEIFERT_URL is required");
  const token = await resolveToken({
    ...(values.token ? { token: values.token } : {}),
    ...(values["token-file"] ? { tokenFile: values["token-file"] } : {}),
    environment: io.environment,
  });
  const api = new SeifertClient({
    url,
    token,
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  const key = values["idempotency-key"];
  const tags = values.tag?.length
    ? Object.fromEntries(
        values.tag.map((pair) => {
          const at = pair.indexOf("=");
          if (at <= 0) throw new CliError(`--tag ${pair}: expected key=value`);
          return [pair.slice(0, at), pair.slice(at + 1)];
        }),
      )
    : undefined;
  const reason = values.reason === undefined ? {} : { reason: values.reason };
  let result: { status: number; body: unknown };
  switch (command) {
    case "plan": {
      const vars = variables(values.var);
      result = await api.submit(
        target,
        {
          kind: "plan",
          ...(values.ref ? { ref: values.ref } : {}),
          ...(values.sha ? { sha: values.sha } : {}),
          ...(values["version-id"] ? { versionId: values["version-id"] } : {}),
          ...(vars ? { variables: vars as never } : {}),
          ...(values.timeout ? { timeout: values.timeout } : {}),
          ...(values["carry-over-from"]
            ? { carryOverFrom: values["carry-over-from"] }
            : {}),
          ...(tags ? { tags } : {}),
        },
        key,
      );
      break;
    }
    case "approval":
      result = await api.approval(target);
      break;
    case "approve":
    case "reject":
    case "withdraw":
      if (command === "withdraw" && !values.obligation?.length)
        throw new CliError("withdraw needs --obligation <id>");
      if (values["with-credentials"] && command !== "approve")
        throw new CliError("--with-credentials goes with approve");
      result = await api.decideShown(target, command, {
        ...(values.obligation ? { obligations: values.obligation } : {}),
        ...(values.comment === undefined ? {} : { comment: values.comment }),
        ...(key ? { idempotencyKey: key } : {}),
      });
      if (values["with-credentials"])
        result = {
          status: result.status,
          body: {
            ...(result.body as object),
            credentials: await lendTo(api, target, values, io),
          },
        };
      break;
    case "lend":
      result = {
        status: 201,
        body: { credentials: await lendTo(api, target, values, io) },
      };
      break;
    case "apply":
      if (!values.plan) throw new CliError("apply needs --plan <planId>");
      result = await api.submit(
        target,
        {
          kind: "apply",
          planId: values.plan,
          ...(values.timeout ? { timeout: values.timeout } : {}),
          ...(tags ? { tags } : {}),
        },
        key,
      );
      break;
    case "status":
      result = await api.job(target);
      break;
    case "cancel":
      result = await api.cancel(target, reason);
      break;
    default:
      result = await api.unlock(target, reason);
  }
  io.out(JSON.stringify(result.body, null, 2));
}

/**
 * Lend the approver's own temporary AWS credentials (`aws-credentials.ts`) to slots of a plan:
 * the `--slot`s named, else the one slot still unfilled. The credentials go to the API over
 * TLS, which validates and encrypts them; they are never written anywhere by the CLI.
 */
async function lendTo(
  api: SeifertClient,
  planId: string,
  values: { slot?: string[]; profile?: string },
  io: Io,
) {
  let slots = values.slot ?? [];
  if (!slots.length) {
    const { body: view } = await api.approval(planId);
    const open = view.credentials.filter((s) => !s.supplied).map((s) => s.slot);
    if (open.length !== 1)
      throw new CliError(
        open.length
          ? `plan ${planId} has several unfilled slots (${open.join(", ")}); name them with --slot`
          : `plan ${planId} has no unfilled credential slot`,
      );
    slots = open;
  }
  const { credentials, source } = await resolveAwsCredentials({
    environment: io.environment,
    ...(values.profile === undefined ? {} : { profile: values.profile }),
    ...(io.fetch ? { fetch: io.fetch } : {}),
    ...(io.awsCredentials ?? {}),
  });
  const lent = [];
  for (const slot of slots) {
    const { body } = await api.supplyCredentials(planId, { slot, credentials });
    lent.push({ ...body.credential, source });
  }
  return lent;
}

/** Run one command; the exit code is 0, 1 (refused or failed) or 2 (usage). */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === "validate" || command === "build") {
      await operator(command, rest, io);
      return 0;
    }
    if (command === "infra" && rest[0] === "generate") {
      await operator("generate", rest.slice(1), io);
      return 0;
    }
    if (command === "reviewer" && rest[0] === "eval")
      return await reviewerEval(rest.slice(1), io);
    if (command === "reviewer" && rest[0] === "serve")
      return await reviewerServe(rest.slice(1), io);
    if (command === "standalone" && rest[0] === "serve")
      return await standaloneServe(rest.slice(1), io);
    if (command === "standalone" && rest[0] === "token")
      return await standaloneToken(rest.slice(1), io);
    if (
      command &&
      [
        "plan",
        "apply",
        "status",
        "cancel",
        "unlock",
        "approval",
        "approve",
        "reject",
        "withdraw",
        "lend",
      ].includes(command)
    ) {
      await client(command, rest, io);
      return 0;
    }
    io.err(USAGE);
    return 2;
  } catch (error) {
    if (error instanceof AwsCredentialsError) {
      io.err(`seifert: ${error.message}`);
      return 1;
    }
    if (error instanceof CliError) {
      io.err(`seifert: ${error.message}`);
      for (const issue of error.issues)
        io.err(`  ${issue.path}: ${issue.message}`);
      return 1;
    }
    if (error instanceof ApiClientError) {
      io.err(`seifert: ${error.status} ${error.code}: ${error.message}`);
      for (const issue of error.issues)
        io.err(`  ${issue.path}: ${issue.message}`);
      if (error.jobId) io.err(`  job: ${error.jobId}`);
      return 1;
    }
    if (error instanceof TypeError && "code" in error) {
      // parseArgs: an unknown option or a missing value.
      io.err(`seifert: ${error.message}\n${USAGE}`);
      return 2;
    }
    io.err(
      `seifert: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}
