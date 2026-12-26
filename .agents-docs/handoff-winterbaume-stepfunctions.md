# Hand-off: what Seifert needs from winterbaume's Step Functions

For the agent working on winterbaume (github.com/moriyoshi/winterbaume). Written 2026-12-26 from Seifert's code.
The full definition Seifert deploys is attached as
[`handoff-winterbaume-stepfunctions.definition.json`](./handoff-winterbaume-stepfunctions.definition.json),
rendered by Seifert's generator with one ECS executor (`ecs`) and one Lambda executor (`small`).

## Why

Seifert runs Terraform jobs through one Step Functions state machine per deployment: a STANDARD workflow written
in JSONata that calls Seifert's `steps` Lambda function for every step and starts the runner on ECS or Lambda.
On winterbaume v0.2.12 Seifert can already test everything around it: DynamoDB, S3, KMS, Secrets Manager, STS,
zip Lambda execution, and the real runner in docker. Step Functions is the gap. Executions are accepted but stay
`RUNNING` and never move. Seifert's tests therefore replace the state machine with an in-process orchestrator
that calls the same step handlers. The goal is to drop that stand-in.

## Priorities

1. **P0: run the definition end to end with `lambda:invoke` of a zip function.** All the states and fields
   listed below, interpreted for real, with each Task calling the `steps` function (a zip Node 22 function that
   winterbaume already executes) synchronously and continuing with its result. With this alone, a job's
   plan-to-gate path and its finalization run.
2. **P0: `lambda:invoke.waitForTaskToken` with `SendTaskSuccess`, `SendTaskFailure` and `TimeoutSeconds`.** The
   approval gate waits this way, and every approval resumes it.
3. **P1: `StopExecution`.** Cancelling a job stops its execution.
4. **P2: the runner's integration.** One of these is enough, and the first is likely cheaper:
   - `lambda:invoke` (`RequestResponse`) of a **container-image** Lambda function (`PackageType: Image`): the
     runner image is a Lambda runtime when `AWS_LAMBDA_RUNTIME_API` is set;
   - `ecs:runTask.sync` that really runs the Fargate task's container and waits for it to stop.

   Until then, Seifert can point the run at a zip Lambda stub for tests.

## The API calls Seifert makes

Seifert signs each call with SigV4 (service `states`), sends it as JSON with `x-amz-target: AWSStepFunctions.<Action>`
and content type `application/x-amz-json-1.0`, and reads error codes from `__type` or `x-amzn-errortype`.

| Action | Seifert sends | Seifert relies on |
|---|---|---|
| `StartExecution` | `stateMachineArn`, `name` (the job ID, a UUID), `input` (`{"jobId": "..."}`) | `executionArn` exactly `arn:aws:states:<region>:<account>:execution:<state machine name>:<name>` (checked for equality). The same `name` again while running: 200 with the same ARN; a closed execution with that name: `ExecutionAlreadyExists` (both are treated as success). |
| `SendTaskSuccess` | `taskToken`, `output` (a JSON string) | The waiting Task completes. A token whose Task has already ended answers `TaskTimedOut`; an unknown or malformed one, `TaskDoesNotExist` or `InvalidToken`. |
| `SendTaskFailure` | `taskToken`, `error` (at most 256 characters), `cause` (at most 32768) | The waiting Task fails with that `Error` and `Cause`, so the state's `Catch` sees them. |
| `StopExecution` | `executionArn`, `error` (`Seifert.Stopped`), `cause` | The execution ends `ABORTED`. An unknown execution answers `ExecutionDoesNotExist`. |

Tokens: Seifert stores `$states.context.Task.Token` and refuses one longer than 2048 characters.

Provisioning: Terraform's `aws_sfn_state_machine` (AWS provider 6.75) creates it with `type = "STANDARD"`, a
`role_arn`, and `logging_configuration` (a CloudWatch Logs group, `level = "ERROR"`, `include_execution_data =
false`). The logging and the role only need to be accepted and stored; Seifert needs neither enforced. A test may
call `CreateStateMachine` directly instead.

## What the definition uses

Top level: `QueryLanguage: "JSONata"`, `StartAt`, `States`, `Comment`. There is no JSONPath: no `InputPath`,
`Parameters`, `ResultPath`, `ResultSelector` or `OutputPath` anywhere.

### State types and fields

| Type | Fields used |
|---|---|
| `Pass` | `Output` (JSONata) |
| `Task` | `Resource`, `Arguments` (JSONata inside, see below), `Output`, `TimeoutSeconds` (a JSONata expression evaluating to a number), `Retry`, `Catch`, `Next` |
| `Choice` | `Choices[].Condition` (JSONata boolean), `Choices[].Next`, `Default` |
| `Wait` | `Seconds` (a number: 15, 30 by default, smaller in tests) |
| `Parallel` | `Branches` (two), `Catch`, `Next` |
| `Fail` | `Error` (literal), `Cause` (a literal or JSONata) |
| `Succeed` | none |

`Retry` entries use `ErrorEquals`, `IntervalSeconds`, `MaxAttempts`, `BackoffRate`, `MaxDelaySeconds` and
`JitterStrategy: "FULL"`. Jitter can be approximate. `Catch` entries use `ErrorEquals`, `Next` and `Output`
(JSONata over `$states.input` and `$states.errorOutput`).

### JSONata

- **Functions:** `$merge`, `$sift` with a lambda argument (`function($v, $k) { $k != 'review' }`), `$exists`,
  `$string`, plus `and`, `!=`, `=` and the ternary `? :`.
- **Variables:** `$states.input`, `$states.result` (`Payload` of a Lambda result), `$states.errorOutput` (with
  `Error` and `Cause`), and `$states.context.Task.Token`.
- **Templates:** an expression can be the whole value (`"{% $states.input %}"`) or sit nested inside `Arguments`
  objects, such as `Payload: { step: "gate", state: "{% $states.input %}" }`. Each nested string is evaluated, and
  the result keeps its JSON type (an object, a number).

### Semantics Seifert depends on

- **`lambda:invoke` result:** `$states.result.Payload` is the function's response **parsed as JSON** (an object),
  not a string. Seifert's `Output` for most steps is `{% $states.result.Payload %}`.
- **Lambda function errors:** a function that throws fails the Task with `Error` set to the function's
  `errorType` and `Cause` set to the error payload as a string, and the Task's `Retry`/`Catch` apply.
  `States.ALL` must match it. Transient service errors are retried by name: `Lambda.ServiceException`,
  `Lambda.AWSLambdaException`, `Lambda.SdkClientException`, `Lambda.TooManyRequestsException`,
  `Lambda.ClientExecutionTimeoutException`.
- **`InvocationType: "Event"`** in `Arguments` (the `Review` state): the invocation is queued and the Task ends
  at once, without waiting for the function.
- **`TimeoutSeconds` from an expression:** `{% $states.input.gate.timeoutSeconds %}` (at most 21600) and
  `{% $states.input.run.timeoutSeconds %}` (up to the job's limit, hours). When it passes, the Task fails with
  `States.Timeout`, and a `Catch` on `States.Timeout` takes it, ahead of a later `States.ALL` entry.
- **`waitForTaskToken`:** the Lambda call returns at once, then the Task waits for `SendTaskSuccess` or
  `SendTaskFailure` on its token, or for `TimeoutSeconds`. `SendTaskFailure`'s `error` and `cause` become the
  Task's `Error` and `Cause`. Seifert's `Output` there does not read the result.
- **`Parallel`:** the run state has two branches:
  - the runner Task, which always ends in a `Fail` state (`Seifert.RunnerStopped`, `Seifert.RunTimedOut` or
    `Seifert.RunFailed`);
  - an endless watch loop (`Wait`, then a `steps` Task, then back to the `Wait`).

  A `Fail` in one branch must fail the whole `Parallel` with that branch's `Error` and `Cause`, stop the other
  branch, and hand both to the `Parallel`'s `Catch`, so that `$states.errorOutput.Error` is
  `Seifert.RunnerStopped`, and so on. Seifert reads that name to finalize the job, so it must arrive intact. The
  `Parallel` never succeeds normally.
- **`Fail.Cause` as JSONata:** evaluated against the `Fail` state's input
  (`{% $exists($states.input.Error) ? $string($states.input.Error) : 'unknown' %}`).
- **`Choice.Default`** when no condition holds; `Condition` values are booleans from JSONata.
- **Ending:** a normal run ends in `Succeed` (`Done`); a broken one in `Fail` (`FinalizeFailed`).

### The run integrations (P2)

- **`arn:aws:states:::lambda:invoke` on the runner function** with `InvocationType: "RequestResponse"` and
  `Payload` `{ jobId, stack, planId, phase, runId }`. It is synchronous, so the Task ends when the invocation does.
  The function is a container image.
- **`arn:aws:states:::ecs:runTask.sync`** with Pascal-case `Arguments`:
  - `Cluster`, `TaskDefinition`, `LaunchType: "FARGATE"`, `PlatformVersion: "LATEST"`, `Count: 1`;
  - `StartedBy: "seifert-runner"`, `ClientToken` (the run ID), `EnableExecuteCommand: false`;
  - `NetworkConfiguration.AwsvpcConfiguration` (`Subnets`, `SecurityGroups`, `AssignPublicIp: "DISABLED"`);
  - `Overrides.ContainerOverrides[{ Name: "runner", Environment: [SEIFERT_JOB_ID, SEIFERT_STACK, SEIFERT_PLAN_ID] }]`;
  - `Tags` (`seifert:job`, `seifert:stack`, `seifert:plan`, `seifert:phase`).

  The Task waits until the task stops. A container that exits non-zero fails the Task (`States.TaskFailed`).
  `ClientToken` makes a repeated start idempotent. When the execution is stopped, a real `StopTask` is welcome
  but not relied on: Seifert's `Finalize` step cancels the task itself.
- **The runner's environment, ECS:** Seifert's runner reads its base credentials from the container
  credentials endpoint (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`) and refuses to start if they can be read in
  any `/proc/<pid>/environ` of its container. So with ECS it is PID 1 with no init process.
- **The runner's environment, Lambda:** Seifert's runner reads `AWS_LAMBDA_RUNTIME_API`, and its credentials
  from the Lambda environment, through `process.execve`.

## Not needed

IAM or role enforcement, CloudWatch log delivery, X-Ray, EXPRESS workflows, `Map` and distributed map, activities,
`HeartbeatSeconds`, JSONPath, versions and aliases, redrive. Seifert never calls `DescribeExecution` or
`GetExecutionHistory`, but they would make failing tests much easier to read, so they are welcome. Waits can run in
real time: tests render the definition with short `Wait` seconds and short timeouts.

## How Seifert will check it

Seifert's opt-in test `packages/platforms/aws/src/winterbaume.emulated.test.ts` runs today with the in-process
orchestrator. With these features, it would create the state machine from the attached definition, rendered with
1-second waits. It would deploy the `steps` function as a zip Lambda (`seifert build`'s bundle, with `--lambda-execute
--lambda-network`) and use the real `orchestrator-sfn` adapter for `StartExecution`, `SendTaskSuccess` and
`StopExecution`. Then it would expect:
- two plans to reach `AWAITING_APPROVAL` one after the other;
- an approval to arm the plan through `SendTaskSuccess`;
- the gate's `TimeoutSeconds` to wake it on its own;
- a cancelled job to stop its execution;
- the apply to finish `SUCCEEDED`.

The runner would run through the P2 integration once it exists, and through a zip stub until then.

Filed as moriyoshi/winterbaume#97 (2026-12-26).
