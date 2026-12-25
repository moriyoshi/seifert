import {
  RUNNER_JOB_ID_ENV,
  RUNNER_PLAN_ID_ENV,
  RUNNER_STACK_ENV,
  runnerInvocationSchema,
  type Store,
} from "@moriyoshi/seifert-core";
import { FakeRunner } from "@moriyoshi/seifert-testing";

/**
 * An offline fake of Lambda's `Invoke` (`POST /2015-03-31/functions/{name}/invocations`) behind a
 * `fetch` function, following the documented shapes: an `Event` invocation answers 202 with the
 * request ID in `x-amzn-RequestId`; a function the fake does not know is a 404
 * `ResourceNotFoundException` (`x-amzn-ErrorType`). Requests must carry a SigV4 `Authorization`.
 *
 * Each invocation plays the runner's side as `packages/runner` does in Lambda mode, over the given
 * store: it claims the phase (`START#<phase>`; a second invocation of a claimed phase does
 * nothing), runs a {@link FakeRunner} with the payload's job values as its environment, polls for a
 * stop request every `pollMs` (a request is the runner's graceful stop, `SIGTERM` to the fake),
 * and writes a report when the runner exits. `deadlineMs` after the invocation Lambda would stop
 * it (SIGKILL to the fake, no report).
 */
export function fakeLambda(options: {
  functionName: string;
  store: Store;
  pollMs?: number;
  deadlineMs?: number;
  now?: () => number;
}) {
  const runners = new Map<string, FakeRunner>();
  const calls: { functionName: string; type: string; payload: unknown }[] = [];
  let invocations = 0;
  let next = 0;
  const now = options.now ?? Date.now;
  const fail = (status: number, type: string) =>
    new Response(JSON.stringify({ Type: "User", message: type }), {
      status,
      headers: { "x-amzn-errortype": type },
    });

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "))
      return fail(403, "UnrecognizedClientException");
    const url = new URL(String(input));
    const match = /^\/2015-03-31\/functions\/([^/]+)\/invocations$/.exec(
      url.pathname,
    );
    if (!match || init?.method !== "POST")
      return fail(404, "UnknownOperationException");
    const functionName = decodeURIComponent(match[1] as string);
    const type = headers.get("x-amz-invocation-type") ?? "RequestResponse";
    let payload: unknown;
    try {
      payload = JSON.parse(String(init?.body ?? ""));
    } catch {
      return fail(400, "InvalidRequestContentException");
    }
    calls.push({ functionName, type, payload });
    if (functionName !== options.functionName)
      return fail(404, "ResourceNotFoundException");
    if (type !== "Event") return fail(400, "InvalidParameterValueException");
    invocations += 1;
    const requestId = `00000000-0000-4000-8000-${(++next).toString(16).padStart(12, "0")}`;
    await runInvocation(requestId, payload);
    return new Response(null, {
      status: 202,
      headers: { "x-amzn-requestid": requestId },
    });
  };

  async function runInvocation(requestId: string, raw: unknown) {
    const parsed = runnerInvocationSchema.safeParse(raw);
    if (!parsed.success) return;
    const payload = parsed.data;
    const journal = options.store.runnerJournal(payload.jobId);
    try {
      await journal.started({
        phase: payload.phase,
        at: now(),
        invocation: requestId,
        deadlineAt: now() + (options.deadlineMs ?? 900_000),
      });
    } catch {
      return; // claimed by another invocation: nothing to do
    }
    const runner = new FakeRunner({
      [RUNNER_JOB_ID_ENV]: payload.jobId,
      [RUNNER_STACK_ENV]: payload.stack,
      [RUNNER_PLAN_ID_ENV]: payload.planId,
    });
    runners.set(payload.jobId, runner);
    let stopping = false;
    const poll = setInterval(async () => {
      const records = await options.store.readRunnerRecords(payload.jobId);
      if (records.stops?.[payload.phase] && !stopping) {
        stopping = true;
        clearInterval(poll);
        runner.signal("SIGTERM");
      }
    }, options.pollMs ?? 2);
    const kill = setTimeout(
      () => runner.signal("SIGKILL"),
      options.deadlineMs ?? 900_000,
    );
    runner.onExit((code) => {
      clearInterval(poll);
      clearTimeout(kill);
      if (code === 137) return; // stopped by Lambda: no report
      void journal.report({
        at: now(),
        phase: payload.phase,
        status: code === 0 ? "SUCCEEDED" : "FAILED",
        lock: { mayBeHeld: false },
        report: { exitCode: code },
      });
    });
  }

  return { fetch, runners, calls, invocations: () => invocations };
}
