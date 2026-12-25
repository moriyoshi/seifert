import {
  RUN_FAILED_ERROR,
  RUN_TIMED_OUT_ERROR,
  RUNNER_STOPPED_ERROR,
  STATE_MACHINE_RUN,
  UNSUPPORTED_EXECUTORS,
  type WorkflowStep,
} from "@moriyoshi/seifert-core";

/** The job values the state machine's executor tasks read (moved to `core/workflow.ts`). */
export { STATE_MACHINE_RUN };

/** An executor the state machine can run: its manifest id and its integration's arguments. */
export interface StateMachineExecutor {
  /** The selection's manifest id (`executor-ecs`, `executor-lambda`). */
  id: string;
  /**
   * The integration's arguments, which the executor's module renders: for `executor-ecs` the
   * `ecs:runTask.sync` arguments (`toStatesParameters`), for `executor-lambda` the
   * `lambda:invoke` arguments (`statesInvokeArguments`).
   */
  runTask?: Record<string, unknown>;
}

/**
 * The Task resource each executor's run uses. `ecs:runTask.sync` waits for the task to stop;
 * `lambda:invoke` (a synchronous `RequestResponse` invocation) ends when the invocation does.
 * CodeBuild is not supported (`UNSUPPORTED_EXECUTORS`): CodeBuild runs build commands with a
 * shell in the build image, which the runner image has none of (ARCHITECTURE.md, "Executors not
 * supported").
 */
export const EXECUTOR_RESOURCES: Readonly<Record<string, string>> = {
  "executor-ecs": "arn:aws:states:::ecs:runTask.sync",
  "executor-lambda": "arn:aws:states:::lambda:invoke",
};

export interface StateMachineOptions {
  /** The `steps` function's ARN (the step handlers). */
  stepsFunctionArn: string;
  /** The deployment's executors by key. */
  executors: Readonly<Record<string, StateMachineExecutor>>;
  /** Between WaitForLease attempts. Default 15 s. */
  leasePollSeconds?: number;
  /** Between Finalize's checks of a stopping executor. Default 15 s. */
  stopWaitSeconds?: number;
  /** Between checks for a cancellation request while the executor runs. Default 30 s. */
  watchSeconds?: number;
}

export interface StateMachineIssue {
  path: string;
  message: string;
}

/**
 * The executors the state machine cannot run, by setting path: those without an integration in
 * {@link EXECUTOR_RESOURCES} (an unsupported one, such as CodeBuild, with its reason), and those whose
 * module rendered no arguments.
 */
export function stateMachineIssues(
  executors: Readonly<Record<string, StateMachineExecutor>>,
): StateMachineIssue[] {
  const issues: StateMachineIssue[] = [];
  if (Object.keys(executors).length === 0)
    issues.push({ path: "executors", message: "at least one executor" });
  for (const [key, executor] of Object.entries(executors)) {
    if (!/^[a-z][a-z0-9]*$/.test(key))
      issues.push({ path: `executors.${key}`, message: "not an executor key" });
    if (Object.hasOwn(UNSUPPORTED_EXECUTORS, executor.id))
      issues.push({
        path: `executors.${key}`,
        message: UNSUPPORTED_EXECUTORS[executor.id] as string,
      });
    else if (!Object.hasOwn(EXECUTOR_RESOURCES, executor.id))
      issues.push({
        path: `executors.${key}`,
        message: `orchestrator-sfn runs ${Object.keys(EXECUTOR_RESOURCES).join(" and ")}, not ${executor.id}`,
      });
    else if (!executor.runTask)
      issues.push({
        path: `executors.${key}`,
        message: `${executor.id} needs its module's arguments for the state machine`,
      });
  }
  return issues;
}

const LAMBDA_TRANSIENT = [
  "Lambda.ServiceException",
  "Lambda.AWSLambdaException",
  "Lambda.SdkClientException",
  "Lambda.TooManyRequestsException",
  "Lambda.ClientExecutionTimeoutException",
];

/** A Catch's output: the state's input with the error, routed to Finalize. */
const TO_FINALIZE =
  "{% $merge([$states.input, {'next': 'finalize', 'failure': {'error': $states.errorOutput.Error, 'cause': $states.errorOutput.Cause}}]) %}";

/** After Review: the state without the review request, on to the gate. */
const REVIEW_TO_GATE =
  "{% $merge([$sift($states.input, function($v, $k) { $k != 'review' }), {'next': 'gate'}]) %}";

function stepTask(
  stepsFunctionArn: string,
  step: WorkflowStep,
  next: string,
  options: {
    catchTo?: string;
    keepInput?: boolean;
    retry?: Record<string, unknown>[];
  } = {},
): Record<string, unknown> {
  return {
    Type: "Task",
    Resource: "arn:aws:states:::lambda:invoke",
    Arguments: {
      FunctionName: stepsFunctionArn,
      Payload: { step, state: "{% $states.input %}" },
    },
    Output: options.keepInput
      ? "{% $states.input %}"
      : "{% $states.result.Payload %}",
    Retry: options.retry ?? [
      {
        ErrorEquals: LAMBDA_TRANSIENT,
        IntervalSeconds: 2,
        MaxAttempts: 6,
        BackoffRate: 2,
        JitterStrategy: "FULL",
      },
      // Every step is idempotent, so a failed step (a throttled store, say) is retried too.
      {
        ErrorEquals: ["States.ALL"],
        IntervalSeconds: 2,
        MaxAttempts: 3,
        BackoffRate: 2,
        JitterStrategy: "FULL",
      },
    ],
    Catch: [
      options.catchTo === undefined || options.catchTo === "Finalize"
        ? { ErrorEquals: ["States.ALL"], Next: "Finalize", Output: TO_FINALIZE }
        : {
            ErrorEquals: ["States.ALL"],
            Next: options.catchTo,
            Output: "{% $states.input %}",
          },
    ],
    Next: next,
  };
}

function runState(
  key: string,
  executor: StateMachineExecutor,
  watchSeconds: number,
) {
  return {
    Type: "Parallel",
    Comment:
      "The runner, and beside it a watch for cancellation requests. The executor branch always ends in a Fail state, which aborts the watch branch.",
    Branches: [
      {
        StartAt: `RunTask_${key}`,
        States: {
          [`RunTask_${key}`]: {
            Type: "Task",
            Resource: EXECUTOR_RESOURCES[executor.id],
            Arguments: executor.runTask,
            // The time to the job's hard deadline plus the runner's exit grace (BeforeRun). Step
            // Functions does not promise to stop the task when this passes; Finalize does. No
            // Retry: a retried start could start a second runner (ECS) or meet the first's phase
            // claim and end while it still runs (Lambda); Finalize settles every error.
            TimeoutSeconds: "{% $states.input.run.timeoutSeconds %}",
            Catch: [
              { ErrorEquals: ["States.Timeout"], Next: `RunTimedOut_${key}` },
              {
                ErrorEquals: ["States.ALL"],
                Next: `RunFailed_${key}`,
                Output: "{% $states.errorOutput %}",
              },
            ],
            Next: `RunnerStopped_${key}`,
          },
          [`RunnerStopped_${key}`]: {
            Type: "Fail",
            Error: RUNNER_STOPPED_ERROR,
          },
          [`RunTimedOut_${key}`]: { Type: "Fail", Error: RUN_TIMED_OUT_ERROR },
          [`RunFailed_${key}`]: {
            Type: "Fail",
            Error: RUN_FAILED_ERROR,
            Cause:
              "{% $exists($states.input.Error) ? $string($states.input.Error) : 'unknown' %}",
          },
        },
      },
      {
        StartAt: `WatchWait_${key}`,
        States: {
          [`WatchWait_${key}`]: {
            Type: "Wait",
            Seconds: watchSeconds,
            Next: `Watch_${key}`,
          },
        },
      },
    ],
    Catch: [
      { ErrorEquals: ["States.ALL"], Next: "Finalize", Output: TO_FINALIZE },
    ],
    Next: "Finalize",
  };
}

/**
 * The job workflow as an Amazon States Language definition (JSONata), driving the step handlers
 * of `core/workflow.ts` through the `steps` function:
 *
 * ```
 * Prepare -> Route -> WaitForLease -> Route -(leaseWait)-> LeaseWait -> WaitForLease ...
 *                  -> BeforeRun -> Route -> RunOn -> Run_<key> (Parallel: ecs:runTask.sync or lambda:invoke | Watch loop)
 *                  -> Finalize -> Route -(stopWait)-> StopWait -> Finalize ...
 *                  -> Gate -> Route -(gateWait)-> GateWait (lambda:invoke.waitForTaskToken) -> Gate ...
 *                               -(review)-> Review (lambda:invoke, Event: not waited for) -> Gate ...
 *                  -> Notify -> Route -> Done
 * ```
 *
 * GateWait calls the `gateWait` step with the task token, which stores it on the job; the API
 * resumes it (`SendTaskSuccess`) when a decision is recorded, and its `TimeoutSeconds` (the
 * evaluator's `wakeAt`, from the state) ends the wait otherwise. Either way the Gate step runs
 * again. Notify delivers the state's events, retried with backoff for about an hour; when it
 * keeps failing the workflow goes on without them (`after`).
 *
 * Each step's result names the next state (`next`), which `Route` follows. `queueTimeout` is
 * enforced by WaitForLease itself (`Scheduler.acquire` ends a job that waited too long); the Wait
 * state only spaces the attempts. Every step and the executor run catch every error and go to
 * Finalize, which releases the lease once the executor has stopped (it cancels a task that may
 * still run, since Step Functions stops a `.sync` task on a best-effort basis only).
 */
export function stateMachineDefinition(
  options: StateMachineOptions,
): Record<string, unknown> {
  const issues = stateMachineIssues(options.executors);
  if (issues.length)
    throw new Error(
      issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "),
    );
  const arn = options.stepsFunctionArn;
  const keys = Object.keys(options.executors).sort();
  const runStates: Record<string, unknown> = {};
  for (const key of keys) {
    const run = runState(
      key,
      options.executors[key] as StateMachineExecutor,
      options.watchSeconds ?? 30,
    );
    const watch = run.Branches[1] as { States: Record<string, unknown> };
    watch.States[`Watch_${key}`] = stepTask(arn, "watch", `WatchWait_${key}`, {
      catchTo: `WatchWait_${key}`,
      keepInput: true,
    });
    runStates[`Run_${key}`] = run;
  }
  const route = (next: string, state: string) => ({
    Condition: `{% $states.input.next = '${next}' %}`,
    Next: state,
  });
  return {
    Comment:
      "Seifert job workflow (generated by orchestrator-sfn's stateMachineDefinition; do not edit)",
    QueryLanguage: "JSONata",
    StartAt: "Init",
    States: {
      Init: {
        Type: "Pass",
        Output: "{% {'jobId': $states.input.jobId} %}",
        Next: "Prepare",
      },
      Prepare: stepTask(arn, "prepare", "Route"),
      Route: {
        Type: "Choice",
        Choices: [
          route("lease", "WaitForLease"),
          route("leaseWait", "LeaseWait"),
          route("beforeRun", "BeforeRun"),
          route("run", "RunOn"),
          route("finalize", "Finalize"),
          route("stopWait", "StopWait"),
          route("gate", "Gate"),
          route("gateWait", "GateWait"),
          route("review", "Review"),
          route("notify", "Notify"),
          route("done", "Done"),
        ],
        // A state without a known `next` is settled by Finalize, which routes on.
        Default: "Finalize",
      },
      WaitForLease: stepTask(arn, "waitForLease", "Route"),
      LeaseWait: {
        Type: "Wait",
        Seconds: options.leasePollSeconds ?? 15,
        Next: "WaitForLease",
      },
      BeforeRun: stepTask(arn, "beforeRun", "Route"),
      RunOn: {
        Type: "Choice",
        Choices: keys.map((key) => ({
          Condition: `{% $states.input.run.executor = '${key}' %}`,
          Next: `Run_${key}`,
        })),
        Default: "Finalize",
      },
      ...runStates,
      Finalize: stepTask(arn, "finalize", "Route", {
        catchTo: "FinalizeFailed",
        retry: [
          {
            ErrorEquals: ["States.ALL"],
            IntervalSeconds: 5,
            MaxAttempts: 10,
            BackoffRate: 2,
            MaxDelaySeconds: 300,
            JitterStrategy: "FULL",
          },
        ],
      }),
      StopWait: {
        Type: "Wait",
        Seconds: options.stopWaitSeconds ?? 15,
        Next: "Finalize",
      },
      Gate: stepTask(arn, "gate", "Route"),
      GateWait: {
        Type: "Task",
        Resource: "arn:aws:states:::lambda:invoke.waitForTaskToken",
        Arguments: {
          FunctionName: arn,
          Payload: {
            step: "gateWait",
            state: "{% $states.input %}",
            taskToken: "{% $states.context.Task.Token %}",
          },
        },
        TimeoutSeconds: "{% $states.input.gate.timeoutSeconds %}",
        Output: "{% $merge([$states.input, {'next': 'gate'}]) %}",
        Retry: [
          {
            ErrorEquals: LAMBDA_TRANSIENT,
            IntervalSeconds: 2,
            MaxAttempts: 6,
            BackoffRate: 2,
            JitterStrategy: "FULL",
          },
        ],
        Catch: [
          {
            ErrorEquals: ["States.Timeout"],
            Next: "Gate",
            Output: "{% $merge([$states.input, {'next': 'gate'}]) %}",
          },
          {
            ErrorEquals: ["States.ALL"],
            Next: "Finalize",
            Output: TO_FINALIZE,
          },
        ],
        Next: "Gate",
      },
      // S11a: the managed reviews run in an invocation of their own (`Event`, not waited for), so
      // the gate goes on waiting for humans at once; the Review step resumes the gate's wait when
      // it has recorded the verdicts. A request that cannot be made leaves the review to the
      // gate's deadline (`no-verdict`).
      Review: {
        Type: "Task",
        Resource: "arn:aws:states:::lambda:invoke",
        Arguments: {
          FunctionName: arn,
          InvocationType: "Event",
          Payload: { step: "review", state: "{% $states.input %}" },
        },
        Output: REVIEW_TO_GATE,
        Retry: [
          {
            ErrorEquals: LAMBDA_TRANSIENT,
            IntervalSeconds: 2,
            MaxAttempts: 6,
            BackoffRate: 2,
            JitterStrategy: "FULL",
          },
        ],
        Catch: [
          { ErrorEquals: ["States.ALL"], Next: "Gate", Output: REVIEW_TO_GATE },
        ],
        Next: "Gate",
      },
      Notify: {
        ...stepTask(arn, "notify", "Route", {
          retry: [
            {
              ErrorEquals: ["States.ALL"],
              IntervalSeconds: 5,
              MaxAttempts: 12,
              BackoffRate: 2,
              MaxDelaySeconds: 600,
              JitterStrategy: "FULL",
            },
          ],
        }),
        Catch: [
          {
            ErrorEquals: ["States.ALL"],
            Next: "Route",
            Output:
              "{% $merge([$sift($states.input, function($v, $k) { $k != 'outbox' and $k != 'after' }), {'next': $exists($states.input.after) ? $states.input.after : 'done'}]) %}",
          },
        ],
      },
      // Finalize kept failing: the lease expires on its own and its next holder marks the stack.
      FinalizeFailed: {
        Type: "Fail",
        Error: "Seifert.FinalizeFailed",
        Cause: "Finalize failed repeatedly; the lease expires at its backstop",
      },
      Done: { Type: "Succeed" },
    },
  };
}
