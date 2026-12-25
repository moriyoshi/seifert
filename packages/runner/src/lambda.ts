import {
  type RunnerInvocation,
  runnerInvocationSchema,
} from "@moriyoshi/seifert-core";

/**
 * The runner as a Lambda container image (ARCHITECTURE.md, "Runner", "The Lambda executor (S9)").
 *
 * **Base credentials.** Lambda hands the function role's credentials to the runtime process as
 * `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`; the runner hands them over
 * to a re-executed image of itself and checks every readable `/proc/<pid>/environ` before it
 * serves an invocation (`handover.ts`, shared with the ECS runner). Lambda's own process tree was
 * not observed (no AWS account): the check decides at run time, and a runtime whose init keeps them
 * readable refuses to run (`Runtime.CredentialsExposed`, an init error), with no fallback.
 *
 * **The runtime API** ({@link runtimeLoop}): `GET /2018-06-01/runtime/invocation/next`, then
 * `POST .../{requestId}/response` or `.../error` (https://docs.aws.amazon.com/lambda/latest/dg/runtimes-api.html),
 * one invocation at a time. The payload is {@link runnerInvocationSchema}.
 */

export const RUNTIME_API_ENV = "AWS_LAMBDA_RUNTIME_API";
const RUNTIME_API_VERSION = "2018-06-01";

export class LambdaSetupError extends Error {
  override name = "LambdaSetupError";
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
