/**
 * An offline fake of the Step Functions JSON 1.0 API (`StartExecution`, `SendTaskSuccess`,
 * `SendTaskFailure`, `StopExecution`) behind a `fetch` function, following the documented shapes
 * and error names: a repeated `StartExecution` with the same name and input returns the running
 * execution; a closed one's name is `ExecutionAlreadyExists`; a closed task's token is
 * `TaskTimedOut`; an unknown token `InvalidToken`; an unknown execution
 * `ExecutionDoesNotExist`. `openTask` stands in for a `.waitForTaskToken` state. Requests must
 * carry a SigV4 `Authorization` header (the signature itself is not checked).
 */
export interface FakeExecution {
  arn: string;
  name: string;
  input: string;
  status: "RUNNING" | "SUCCEEDED" | "ABORTED";
  starts: number;
  outputs: unknown[];
  stop?: { error?: string; cause?: string };
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/x-amz-json-1.0" },
  });
const fail = (type: string, status = 400) =>
  reply(
    { __type: `com.amazonaws.swf.service.v2.model#${type}`, message: type },
    status,
  );

export function fakeSfn(stateMachineArn: string) {
  const executions = new Map<string, FakeExecution>();
  const tokens = new Map<string, { execution: string; closed: boolean }>();
  const calls: { action: string; body: Record<string, unknown> }[] = [];
  let next = 0;

  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "))
      return fail("UnrecognizedClientException");
    if (headers.get("content-type") !== "application/x-amz-json-1.0")
      return fail("SerializationException");
    const action =
      headers.get("x-amz-target")?.replace(/^AWSStepFunctions\./, "") ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<
      string,
      unknown
    >;
    calls.push({ action, body });
    if (action === "StartExecution") {
      if (body.stateMachineArn !== stateMachineArn)
        return fail("StateMachineDoesNotExist");
      const name = String(body.name ?? "");
      if (!/^[A-Za-z0-9_.-]{1,80}$/.test(name)) return fail("InvalidName");
      const arn = `${stateMachineArn.replace(":stateMachine:", ":execution:")}:${name}`;
      const existing = executions.get(arn);
      if (existing) {
        if (existing.status === "RUNNING" && existing.input === body.input)
          return reply({ executionArn: arn, startDate: 1 });
        return fail("ExecutionAlreadyExists");
      }
      executions.set(arn, {
        arn,
        name,
        input: String(body.input),
        status: "RUNNING",
        starts: 1,
        outputs: [],
      });
      return reply({ executionArn: arn, startDate: 1 });
    }
    if (action === "SendTaskSuccess" || action === "SendTaskFailure") {
      const token = tokens.get(String(body.taskToken));
      if (!token) return fail("InvalidToken");
      const execution = executions.get(token.execution);
      if (token.closed || execution?.status !== "RUNNING")
        return fail("TaskTimedOut");
      token.closed = true;
      execution.outputs.push(
        action === "SendTaskSuccess"
          ? JSON.parse(String(body.output))
          : { failure: { error: body.error, cause: body.cause } },
      );
      return reply({});
    }
    if (action === "StopExecution") {
      const execution = executions.get(String(body.executionArn));
      if (!execution) return fail("ExecutionDoesNotExist");
      if (execution.status === "RUNNING") {
        execution.status = "ABORTED";
        execution.stop = {
          ...(typeof body.error === "string" ? { error: body.error } : {}),
          ...(typeof body.cause === "string" ? { cause: body.cause } : {}),
        };
      }
      return reply({ stopDate: 2 });
    }
    return fail("UnknownOperationException");
  };

  /** What a `.waitForTaskToken` state does: a fresh token for a running execution. */
  function openTask(executionArn: string): string {
    const token = `AQB${(++next).toString(16).padStart(8, "0")}token`;
    tokens.set(token, { execution: executionArn, closed: false });
    return token;
  }

  return { fetch, executions, calls, openTask };
}
