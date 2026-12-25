import {
  type RunnerInvocation,
  runnerInvocationSchema,
} from "@moriyoshi/seifert-core";

/**
 * The runner as a Lambda container image (ARCHITECTURE.md, "Runner", "The Lambda executor (S9)").
 *
 * **Base credentials.** Lambda hands the function role's credentials to the runtime process as
 * `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`. Terraform's environment is
 * built from nothing, but Terraform's `file()` reads `/proc/<pid>/environ` of any process with its
 * uid, and every process in a Lambda execution environment has the same uid; the runner's own
 * environment would put the base credentials (which may assume the job role with any job's tags)
 * into a plan. So the runner first hands them over to a fresh image of itself:
 *
 * 1. {@link handOver}: the credentials go to a 0600 file in a fresh 0700 directory under `/tmp`,
 *    and the process re-executes itself (`process.execve`, same PID) with an environment without
 *    them, naming the file in {@link BASE_CREDENTIALS_FILE_ENV}. `/proc/<pid>/environ` shows the
 *    environment of the current image only.
 * 2. {@link takeOver}: the new image reads the file and unlinks it (and its directory) before
 *    anything else runs; no Terraform process exists yet, so nothing else can have read it.
 * 3. {@link exposedEnvirons}: the runner reads every `/proc/<pid>/environ` it can and refuses to
 *    serve invocations (an init error) when one still holds any of the credential values, for
 *    example a parent process that kept them. Terraform can read exactly what the runner can, so
 *    this check, made on the real platform at every start, is what makes the claim hold there.
 *
 * Verified offline with `scripts/verify-runner-environ.mjs` (the runner image, uid 65532, a
 * read-only root): without the handover Terraform reads the values from the runner's environ;
 * after it, from none unless an init process (PID 1) kept them. Lambda's own process tree was not
 * observed (no AWS account): the check above decides at run time.
 *
 * **The runtime API** ({@link runtimeLoop}): `GET /2018-06-01/runtime/invocation/next`, then
 * `POST .../{requestId}/response` or `.../error` (https://docs.aws.amazon.com/lambda/latest/dg/runtimes-api.html),
 * one invocation at a time. The payload is {@link runnerInvocationSchema}.
 */

/** The handover file's path, set only on the re-executed image. */
export const BASE_CREDENTIALS_FILE_ENV = "SEIFERT_BASE_CREDENTIALS_FILE";
/** The variables Lambda puts the function role's credentials in. */
export const BASE_CREDENTIAL_VARIABLES = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
] as const;
export const RUNTIME_API_ENV = "AWS_LAMBDA_RUNTIME_API";
const RUNTIME_API_VERSION = "2018-06-01";

export interface BaseCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export class LambdaSetupError extends Error {
  override name = "LambdaSetupError";
}

export interface HandOverDeps {
  mkdtemp(prefix: string): string;
  writeFile(path: string, data: string, mode: number): void;
  execve(file: string, args: string[], env: Record<string, string>): never;
  execPath: string;
  /** `process.execArgv` and `process.argv.slice(1)`: what re-executes the same program. */
  args: string[];
  /** The handover directory's parent (`/tmp`). */
  tmp: string;
}

/** Whether the process is the first image of a Lambda runtime (credentials not yet handed over). */
export function needsHandOver(
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    environment[RUNTIME_API_ENV] !== undefined &&
    environment[BASE_CREDENTIALS_FILE_ENV] === undefined
  );
}

/**
 * Stage 1: write the base credentials to a 0600 file and re-execute without them. Every other
 * variable is kept (Lambda's own non-secret ones, the function's `SEIFERT_*` settings).
 */
export function handOver(
  environment: Readonly<Record<string, string | undefined>>,
  deps: HandOverDeps,
): never {
  const accessKeyId = environment.AWS_ACCESS_KEY_ID;
  const secretAccessKey = environment.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey)
    throw new LambdaSetupError(
      "the Lambda runtime has no base credentials (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY)",
    );
  const credentials: BaseCredentials = {
    accessKeyId,
    secretAccessKey,
    ...(environment.AWS_SESSION_TOKEN
      ? { sessionToken: environment.AWS_SESSION_TOKEN }
      : {}),
  };
  const dir = deps.mkdtemp(`${deps.tmp.replace(/\/+$/, "")}/seifert-base-`);
  const file = `${dir}/credentials.json`;
  deps.writeFile(file, JSON.stringify(credentials), 0o600);
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment))
    if (
      value !== undefined &&
      !(BASE_CREDENTIAL_VARIABLES as readonly string[]).includes(name)
    )
      next[name] = value;
  next[BASE_CREDENTIALS_FILE_ENV] = file;
  return deps.execve(deps.execPath, [deps.execPath, ...deps.args], next);
}

export interface TakeOverDeps {
  readFile(path: string): string;
  unlink(path: string): void;
  rmdir(path: string): void;
}

/** Stage 2: read and remove the handover file; the environment the runner works with. */
export function takeOver(
  environment: Readonly<Record<string, string | undefined>>,
  deps: TakeOverDeps,
): {
  credentials: BaseCredentials;
  environment: Record<string, string | undefined>;
} {
  const file = environment[BASE_CREDENTIALS_FILE_ENV];
  if (!file || !/^\/[^\0]*\/seifert-base-[^/]+\/credentials\.json$/.test(file))
    throw new LambdaSetupError(`${BASE_CREDENTIALS_FILE_ENV} is malformed`);
  for (const name of BASE_CREDENTIAL_VARIABLES)
    if (environment[name] !== undefined)
      throw new LambdaSetupError(`${name} survived the handover`);
  let text: string;
  try {
    text = deps.readFile(file);
  } finally {
    try {
      deps.unlink(file);
    } catch {}
    try {
      deps.rmdir(file.slice(0, file.lastIndexOf("/")));
    } catch {}
  }
  const value = JSON.parse(text) as Partial<BaseCredentials>;
  if (
    typeof value.accessKeyId !== "string" ||
    typeof value.secretAccessKey !== "string" ||
    (value.sessionToken !== undefined && typeof value.sessionToken !== "string")
  )
    throw new LambdaSetupError("the handed-over credentials are malformed");
  const rest = { ...environment };
  delete rest[BASE_CREDENTIALS_FILE_ENV];
  return {
    credentials: {
      accessKeyId: value.accessKeyId,
      secretAccessKey: value.secretAccessKey,
      ...(value.sessionToken ? { sessionToken: value.sessionToken } : {}),
    },
    environment: rest,
  };
}

export interface ProcDeps {
  /** The entries of `/proc`; throws when there is no `/proc`. */
  list(): string[];
  /** `/proc/<pid>/environ`, or null when it cannot be read (another uid, a process gone). */
  environ(pid: string): string | null;
}

/**
 * Stage 3: the processes whose environment (as `/proc/<pid>/environ` shows it to this uid, and so
 * to Terraform) holds any of the secrets. Fails closed: no readable `/proc` is an error.
 */
export function exposedEnvirons(
  secrets: readonly string[],
  deps: ProcDeps,
): string[] {
  const needles = secrets.filter((secret) => secret.length >= 8);
  if (!needles.length) throw new LambdaSetupError("no secrets to look for");
  let entries: string[];
  try {
    entries = deps.list();
  } catch {
    throw new LambdaSetupError(
      "/proc cannot be read, so the runner cannot check that Terraform cannot read its base credentials",
    );
  }
  const exposed: string[] = [];
  let read = 0;
  for (const pid of entries) {
    if (!/^[0-9]+$/.test(pid)) continue;
    const environ = deps.environ(pid);
    if (environ === null) continue;
    read += 1;
    if (needles.some((needle) => environ.includes(needle))) exposed.push(pid);
  }
  if (read === 0)
    throw new LambdaSetupError(
      "no /proc/<pid>/environ was readable, not even the runner's own: the check cannot be made",
    );
  return exposed;
}

export interface Invocation {
  requestId: string;
  /** Lambda's deadline for this invocation (epoch ms). */
  deadlineMs: number;
  payload: RunnerInvocation;
}

export interface RuntimeLoopOptions {
  /** `AWS_LAMBDA_RUNTIME_API` (`host:port`). */
  api: string;
  fetch?: typeof fetch;
  /** Run one invocation; its result is the invocation's response. */
  handle(invocation: Invocation): Promise<unknown>;
  /** Stop after this many invocations (tests); forever by default. */
  limit?: number;
  log?: (message: string) => void;
}

const base = (api: string) => `http://${api}/${RUNTIME_API_VERSION}/runtime`;

/** Report an initialization error (the runtime then exits). */
export async function initError(
  api: string,
  error: { type: string; message: string },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await fetchImpl(`${base(api)}/init/error`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "lambda-runtime-function-error-type": error.type,
    },
    body: JSON.stringify({
      errorMessage: error.message,
      errorType: error.type,
      stackTrace: [],
    }),
  });
}

/**
 * The runtime API loop: one invocation at a time. A payload that is not a runner invocation is an
 * invocation error (`Runtime.InvalidPayload`) and runs nothing; an error the handler throws is
 * `Runtime.RunnerError` with its message only (never a stack, which could quote values).
 */
export async function runtimeLoop(options: RuntimeLoopOptions): Promise<void> {
  const fetchImpl = options.fetch ?? fetch;
  const root = base(options.api);
  for (let served = 0; served < (options.limit ?? Infinity); served++) {
    const next = await fetchImpl(`${root}/invocation/next`);
    if (!next.ok)
      throw new LambdaSetupError(
        `the runtime API answered /invocation/next with ${next.status}`,
      );
    const requestId = next.headers.get("lambda-runtime-aws-request-id") ?? "";
    const invocationId = next.headers.get("lambda-runtime-invocation-id");
    const deadlineMs = Number(next.headers.get("lambda-runtime-deadline-ms"));
    const text = await next.text();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId))
      throw new LambdaSetupError("the runtime API gave no usable request ID");
    const headers = {
      "content-type": "application/json",
      ...(invocationId ? { "lambda-runtime-invocation-id": invocationId } : {}),
    };
    const fail = (type: string, message: string) =>
      fetchImpl(`${root}/invocation/${requestId}/error`, {
        method: "POST",
        headers: { ...headers, "lambda-runtime-function-error-type": type },
        body: JSON.stringify({
          errorMessage: message.slice(0, 1024),
          errorType: type,
          stackTrace: [],
        }),
      });
    let payload: RunnerInvocation;
    try {
      payload = runnerInvocationSchema.parse(JSON.parse(text));
    } catch {
      await fail("Runtime.InvalidPayload", "not a Seifert runner invocation");
      continue;
    }
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
      await fail("Runtime.NoDeadline", "the invocation has no deadline");
      continue;
    }
    try {
      const result = await options.handle({ requestId, deadlineMs, payload });
      await fetchImpl(`${root}/invocation/${requestId}/response`, {
        method: "POST",
        headers,
        body: JSON.stringify(result ?? null),
      });
    } catch (error) {
      options.log?.(
        `invocation ${requestId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      await fail(
        "Runtime.RunnerError",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

/**
 * Poll for a stop request now and then every `intervalMs` until `done` is aborted; abort `controller` when
 * one is found (the same graceful path as SIGTERM). Errors are ignored (the next poll retries).
 */
export function pollStopRequests(options: {
  stopRequested(): Promise<boolean>;
  intervalMs: number;
  controller: AbortController;
  done: AbortSignal;
}): void {
  const tick = async () => {
    if (options.done.aborted || options.controller.signal.aborted) return;
    try {
      if (await options.stopRequested()) {
        options.controller.abort();
        return;
      }
    } catch {}
    if (!options.done.aborted) setTimeout(tick, options.intervalMs).unref?.();
  };
  // At once first: a request written before the runner claimed the phase stops it before any work.
  setTimeout(tick, 0).unref?.();
}
