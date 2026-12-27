# Seifert architecture

## Context

Seifert runs Terraform on behalf of its users. A user, a CI job or an automation asks Seifert to plan or apply a
registered stack. Seifert pulls the stack's source itself, runs Terraform on an ephemeral executor (AWS Lambda or ECS
Fargate), enforces timeouts and preconditions, collects the approvals the stack's policy requires (from
humans and AI reviewers), and applies exactly the plan that was approved.

The control plane owns every piece of state. Clients send requests and read results; they never upload code, choose
where source comes from, or keep job state. Many users and pipelines can work on the same stacks at once. Seifert
serializes changes to each stack, invalidates plans that went stale, and keeps an audit trail that ties every change to
the identity that requested it and the identities that approved it.

Founding decisions:

- **Language:** TypeScript everywhere, the runner included (Node `^22.18.0 || >=23.6.0`, strict, ESM only). Go was
  considered for the runner and not chosen; see [Security posture](#security-posture).
- **Model:** Seifert follows [errtraq](https://github.com/moriyoshi/errtraq)'s design: ports and adapters, one typed
  deployment config that drives both runtime wiring and the generated Terraform, JWT-only authentication with issuers,
  grants and identity-aware proxies.
- **Provisioner:** errtraq's infra provisioner (stack model, validation, Terraform generator, HCL modules) is **forked**
  (copied) into this repository. It is not a shared package and nobody plans to extract one; the two copies may drift
  apart. See [Deployment config and infra generation](#deployment-config-and-infra-generation).
- **First target:** Terraform on AWS. Other IaC tools and clouds are out of scope until requested.
- **Runtime:** Node everywhere. Oganesson was considered for the dashboard and dropped with the TypeScript decision;
  the dashboard is an ordinary Node Lambda. See [Dashboard](#dashboard).

### Terminology

| Term | Meaning |
|---|---|
| **Deployment** | One installation of Seifert itself, described by a deployment config (`defineDeployment`). In errtraq this is called a "stack"; Seifert renames it to avoid the clash below. |
| **Stack** | A Terraform root that Seifert manages, registered in the stack registry with its source, target, policy and limits. |
| **Job** | One execution: a plan, an apply, or (for `auto`) plan, gate and apply in one workflow. |
| **Plan** | The saved result of a plan job: `plan.bin`, its JSON, hashes and fingerprints. Applies reference plans. |
| **Principal** | The canonical identity behind a verified token or proxy assertion. |
| **Obligation** | One approval requirement that a plan must meet before it can be applied. |
| **Slot** | Cloud access an apply needs that an approver must lend with their own temporary credentials. |

## Layering

```
L4  Entrypoints      lambda handlers (api, steps, dashboard) | runner container entry | standalone node server
L3  Apps (Hono)      api app | dashboard BFF app | steps (workflow step handlers) | runner job program
L2  Core services    auth & grants, policy, scheduler (queue/lease/fencing), plan analysis, preconditions,
                     provisioner exclusion, approvals (obligations/quorum/carry-over), credential slots, audit
L1  Ports            Store, Orchestrator, Executor, Source, Blob, Vault, Notifier, Reviewer, Signer, AuditArchive; Clock/Id/Logger
L0  Adapters         dynamodb/sqlite · step-functions/in-process · lambda/ecs/local ·
                     github-app/s3-versioned · s3/fs · kms/local · eventbridge/github-pr/slack · lambda/http · aws-kms/secret · s3 (audit)
```

Rules, as in errtraq:

- `core` and `http` use only Web-standard APIs (fetch, WebCrypto, streams, URL, TextEncoder): no `node:*` imports, no
  Node globals, no cloud SDKs. This keeps them portable and free of cloud dependencies.
- Adapters depend on `core`, never on each other. Platforms compose adapters; only the CLI imports a platform.
- Every adapter package exports exactly `manifest`, `create(config, bindings)` and `infra`. An adapter is not done until
  the matching contract suite in `packages/testing` passes against it.
- No silent degradation: a combination an adapter or platform cannot support is rejected at validation with a message
  that names the setting's path (for example, an `executor: lambda` stack whose `maxTimeout` exceeds 15 minutes).
- `scripts/check-layering.mjs` enforces the import rules.

The runner is the exception to the Web-standard rule: it is a Node program by design (it spawns `terraform`, handles
signals and serves a loopback credentials endpoint). It lives in `packages/runner` and may import `node:*`, but it uses
`core` for everything that is policy rather than process management.

## Repository layout (pnpm workspace)

```
packages/
  core/            domain types, ports, services: auth & grants, policy, scheduler, plan analysis, preconditions,
                   approvals, credential slots; deployment-config schema and model (forked from errtraq)
  http/            Hono apps: api, dashboard BFF, workflow step handlers (`steps` role)
  runner/          the job program: deadline supervisor, terraform driver, credentials endpoint, env scrubbing
  testing/         port contract suites + fakes (vitest)
  reference-reviewer/  the reference LLM reviewer (S11b): a Node program on the reviewer side of the protocol
  cli/             `seifert` CLI: API client (plan/apply/approve/...) with a token it is given (acquiring one is
                   Later; `standalone token` mints one for the standalone local issuer), and the operator
                   commands (validate, build, infra generate, reviewer, standalone) over the deployment config
  infra-gen/       deployment config -> Terraform root (main.tf.json + tfvars.json)   [forked]
  aws-signing/     fetch-based SigV4 (Web-standard)                                  [forked]
  ui/              dashboard SPA (Vite + React)
  adapters/
    store-dynamodb/ store-sqlite/
    orchestrator-sfn/ orchestrator-inprocess/
    executor-lambda/ executor-ecs/ executor-local/
    source-github-app/ source-s3/
    blob-s3/ blob-fs/
    vault-kms/ vault-local/
    notifier-eventbridge/ notifier-github-pr/ notifier-slack/
    audit-s3/
    reviewer-lambda/ reviewer-http/
    signer-aws-kms/ signer-secret/                                                  [forked]
  platforms/
    aws/           control plane on Lambda + Step Functions + DynamoDB + S3 + KMS
    standalone/    one Node process for local development
images/runner/     Dockerfile: distroless Node, pinned terraform, provider filesystem mirror
infra/modules/aws/<component>/   hand-written HCL (forked set + Seifert's own)
deployments/       example deployment configs
evals/reviewer/cases/            the reviewer evaluation set (S11a): plan JSON, context, expected outcome
```

## Components

```
 GitHub Actions / CLI ── Bearer JWS ──▶ API Gateway ──▶ api (Lambda)
 Browser ── IAP ──▶ ALB / Verified Access ──▶ dashboard (Lambda) ──▶ same core services
                                                   │
                      DynamoDB (jobs, queue, leases, plans, approvals, credentials, audit)
                      S3 (plans, logs index, results)   KMS (vault, signer)
                                                   │
 api / dashboard ── StartExecution ──▶ Step Functions (one execution per job)
      Prepare ─▶ WaitForLease ─▶ BeforeRun ─▶ RunExecutor(.sync) ∥ Watch ─▶ Finalize ─▶ [ApprovalGate] ─▶ ...
                                                   │
                         Lambda Invoke | ECS RunTask.sync
                                                   │
                         seifert-runner: pull pinned source, checks, terraform, artifacts
```

- **api** verifies tokens, authorizes the request against the registry, resolves and pins sources, writes the job and
  starts its Step Functions execution. It never runs Terraform.
- **Step Functions** owns each job's lifecycle: queueing, the stack lease, the executor call with its timeout, the
  approval gate, and releasing the lease on every exit path through Catch blocks.
- **runner** is one container image used by the executors (as a Lambda container image and an ECS task). It reads its job, does the work, writes progress and artifacts, and exits.
- **dashboard** is the human interface. It is a separate entry point over the same core services and never accepts
  Bearer tokens.

## Ports

| Port | Responsibility | Adapters |
|---|---|---|
| `Store` | Jobs, queue entries, leases, plans, approvals, credential records, audit events. Conditional writes are part of the contract. | `store-dynamodb`, `store-sqlite` (standalone) |
| `Orchestrator` | Start a job workflow, resume a waiting gate, stop a job. | `orchestrator-sfn`, `orchestrator-inprocess` (standalone) |
| `Executor` | `start(job)`, `status(handle)`, `cancel(handle)`, and a manifest stating `maxTimeout`, disk and network capabilities. | `executor-lambda`, `executor-ecs`, `executor-local` (standalone: a child process or `docker run`) |
| `Source` | `resolve(ref) -> pinned version` at submit time; `fetch(pinned) -> tarball` in the runner. | `source-github-app`, `source-s3` |
| `Blob` | Plan files, plan JSON, results, redacted logs (`BlobStore` in TypeScript: `Blob` is the Web-standard global). The S3 bucket is versioned; old versions expire per prefix, configurable, by default after 1 day for `plans/` (plan files hold sensitive values) and 30 days for `jobs/`. | `blob-s3`, `blob-fs` |
| `Vault` | Encrypt and decrypt short-lived secrets (approver credentials, GitHub installation tokens) bound to an encryption context; MAC plan digests with the deployment's fingerprint key (a KMS `HMAC_256` key, `GenerateMac`), which never leaves the vault. | `vault-kms`, `vault-local` |
| `Notifier` | Deliver approval and job events. At least once. | `notifier-eventbridge`, `notifier-github-pr` (S7), `notifier-slack` (not built), `notifier-local-events` (standalone) |
| `Reviewer` | Managed AI reviewer: given a redacted review bundle, return a schema-checked verdict; anything else is `abstain` (S11a, see [Managed reviewers (S11a)](#managed-reviewers-s11a)). | `reviewer-lambda`, `reviewer-http` |
| `Signer` | ES256 signing for Seifert-issued tokens (later: machine clients). | `signer-aws-kms`, `signer-secret` |
| `AuditArchive` | Write-once objects for the audit export (S7). | `audit-s3` (S3 with Object Lock) |

Port semantics that are part of the contract:

- Job status transitions are compare-and-set on `(status, version)` and carry the stack's fencing token.
- Lease acquisition is a single conditional write; only the head of the stack's queue may acquire.
- `Source.resolve` returns an immutable reference (commit SHA, S3 `versionId`); `fetch` refuses anything else.
- `Executor.cancel` must lead to the runner's graceful-stop path when the runner is alive.
- Notifier and reviewer calls are idempotent on `(event id)` and `(plan id, reviewer id)`.

### Vault, Blob, Executor and Orchestrator (S6a)

`core/vault.ts`, `core/blob.ts`, `core/executor.ts`, `core/orchestrator.ts`; contract suites in `packages/testing`
(`vault-contract.ts`, `blob-contract.ts`, `executor-contract.ts` with a `FakeRunner`, `orchestrator-contract.ts`
with a `MemoryOrchestrator`).

- **Vault.** `encrypt(plaintext, context) -> ciphertext`, `decrypt(ciphertext, context)`, `fingerprintKey` (a
  `FingerprintKey`, so it goes to `planFingerprint` unchanged). The context is a string map of the keys `jobId`,
  `purpose` (`source-token`, `credentials`), `planId`, `slot`, `principal`; `jobId` and `purpose` are required,
  because the runner's decrypt is scoped by `jobId`. Plaintexts are at most 4096 bytes (KMS `Encrypt`; there is no
  envelope encryption). A context mismatch, a tampered ciphertext or another key is `denied`. The source token's
  context is `{ jobId, purpose: source-token }` (`sourceTokenContext`); lent credentials' is `{ jobId: <the plan
  job's ID>, purpose: credentials, planId, slot, principal }` (`credentialsContext`, S8, see [Approver-supplied
  credentials](#approver-supplied-credentials)).
  - `vault-kms`: KMS `Encrypt` / `Decrypt` (the key named on decrypt too) with the context, and `GenerateMac`
    (`HMAC_SHA_256`) on a separate `HMAC_256` key. Module `kms-vault`: `encrypt` (api, dashboard, steps) needs a
    `jobId`, a known `purpose` and only known context keys; `decrypt` (runner) needs `kms:EncryptionContext:jobId`
    equal to the session's `seifert:job` tag, or (S8) `purpose` `credentials` and `kms:EncryptionContext:planId`
    equal to its `seifert:plan` tag; `mac` (runner, requirement row `vault runner mac`). The key policy also denies every
    decrypt outside the caller's own job tag, so no identity policy can let the API decrypt, and denies decrypt and
    MAC to every role but the runner's job role, named `<deployment>-runner-job` (`runner_role_suffixes`; by name,
    since the job role holds the vault's policies and an ARN input would make the two modules depend on each other).
  - `vault-local`: AES-256-GCM with the canonical context as additional data and HMAC-SHA-256, both derived with
    HKDF from one master secret (at least 32 bytes, base64). Every role reads the same key, so the API could
    decrypt; it requires `long-lived-process` and is meant for the standalone platform only.
- **Blob.** `put(key, bytes | stream, { contentType })`, `get(key, { maxBytes, version? })`, `head(key)`. Keys
  are exactly `plans/<planId>/<name>` or `jobs/<jobId>/<name>` (`planBlobKey`, `jobBlobKey`); anything else is
  refused before the backend. Every write records its SHA-256 and is bounded by the adapter's `maxObjectBytes`
  (256 MiB by default; one `PutObject` with `x-amz-checksum-sha256`, no multipart); reads are bounded by the
  caller's `maxBytes`. A missing key is `null`. Capabilities: `read` (api, dashboard, steps: both prefixes),
  `job-read` and `job-write` (runner: `plans/${seifert:plan}/` and `jobs/${seifert:job}/` only, nothing when a tag is
  absent; `job-read` includes `s3:ListBucket` on those prefixes so a missing object answers 404). `blob-fs` keeps no
  versions.
- **Executor.** `start(job) -> handle`, `status(handle)`, `cancel(handle)`. Manifest capabilities checked at
  validation: `maxTimeoutSec`, `ephemeralDiskGiB`, `network` (`private-subnets` or `host`), `gracefulCancel: true`.
  - **The job ID, stack and plan** are all the runner gets from the executor: `SEIFERT_JOB_ID`, `SEIFERT_STACK` and
    `SEIFERT_PLAN_ID` (`-` for a job without a plan) in its environment (ECS container override;
    `runnerEnvironment` in `core/executor.ts`), or in the Lambda invocation's payload with the phase and the run's
    token (`runnerInvocationSchema`, S9). The runner loads everything else from the store. Nothing secret is in a
    start request (RunTask overrides are readable with `ecs:DescribeTasks`).
  - `start` is idempotent per job phase (ECS `clientToken` = `<jobId>.<phase>`, 12 hours; an `auto` job runs the
    runner once per phase, S6b). `status` reports `starting`, `running`, `stopping`, `stopped` (with the exit code)
    or `gone`; the job's outcome is the runner's report, not the exit code. `cancel` of a stopped or unknown run does
    nothing. `find({ jobId, phase })` (S6b) returns the phase's run if the backend still knows it (ECS: `ListTasks`
    by `startedBy`, running and recently stopped, then the `seifert:job` and `seifert:phase` tags), so Finalize can
    stop a run Step Functions started.
  - **ECS.** `runTaskRequest(settings, job)` builds the one RunTask request (Fargate, private subnets, no public
    IP, task tags `seifert:job`, `seifert:stack`, `seifert:plan`, `seifert:phase`, `startedBy: seifert-runner`), and
    `toStatesParameters` capitalizes it for Step Functions' `ecs:runTask.sync`, so the state machine (S6b) and
    the adapter start the runner identically; job values may be JSONata expressions there. `status` and `cancel`
    ignore a task whose `seifert:job` tag is not the handle's job. Module `ecs-runner`: read-only root filesystem,
    a writable `/tmp` volume on ephemeral storage, no init process (the runner is PID 1: see
    [Runner](#runner), "Base credentials per executor"), all capabilities dropped, `stopTimeout` 120 s
    (Fargate's maximum), separate task and execution roles, its own log group, HTTPS-only egress.
  - **Cancel path.** `StopTask` makes ECS send SIGTERM, wait `stopTimeout`, then SIGKILL. The runner treats SIGTERM
    as cancellation: one SIGINT to Terraform, the hard stop after the cancel grace (60 s by default), SIGKILL to its
    process group 10 s later, then its report. 120 s covers that with about 50 s for the report; the runner's
    cancel grace must stay below about 100 s for ECS's SIGKILL never to come first.
  - **Lambda (S9)**: see [The Lambda executor (S9)](#the-lambda-executor-s9). CodeBuild is not supported: see
    [Executors not supported](#executors-not-supported).
- **Orchestrator.** `start({ jobId })` is idempotent (Step Functions: the execution name is the job ID, so job
  IDs are at most 80 characters); `resume({ jobId, token, outcome })` completes a waiting gate once (a used token
  is `conflict`, an unknown one `not-found`); `stop({ jobId }, reason)` ends a workflow and is a no-op for a
  finished or unknown one. The workflow's own cleanup (stopping the executor, releasing the lease) is the
  engine's. Adapters: see below (S6b).

### The job workflow, the API and the orchestrators (S6b)

`core/workflow.ts` (`JobWorkflow`, the `steps` role), `http/api.ts` and `http/api-schema.ts`,
`packages/adapters/orchestrator-sfn`, `packages/adapters/orchestrator-inprocess`.

- **Steps.** Both engines drive the same step handlers in the same order; each takes the workflow state (JSON,
  `workflowStateSchema`) and returns the next one, whose `next` names what the engine does next:
  - **Prepare**: the job's stack is registered and its executor exists (else the job fails, naming
    `stacks.<name>.executor`); a job found mid-way is routed to its step.
  - **WaitForLease**: `Scheduler.acquire`, which never sleeps. `waiting` and `contended` go to a Wait state and back;
    `queueTimeout` is enforced by `acquire` itself (the job ends `TIMED_OUT`, `queue-timeout`).
  - **BeforeRun** (the job is `STARTING`): copies what the runner reads onto the job record (`JobRecord.run`: the
    stack's registry entry, an apply phase's plan record hashes and fingerprints, the source token minted now and
    encrypted under `sourceTokenContext(jobId)`), gives an `auto` job's apply phase its plan record's source with the
    tree digest and an `unlock` job the source of the job that may hold the lock, and records `executor.started` in
    the same write. The run's timeout is the time to the hard deadline plus an exit grace (60 s).
  - **Run**: the executor run (Step Functions `ecs:runTask.sync`; in process `Executor.start` and `status`), with a
    **Watch** beside it every 30 s that stops the executor when a cancellation was requested.
  - **Finalize**: makes sure the executor has stopped (it `find`s the run and `cancel`s it while it still runs,
    checking again every 15 s), then turns the runner's report for the phase (`RUN#<jobId>`) into `plan.completed`,
    `plan.noApplicableChanges`, `apply.completed`, `precondition.failed`, `timed.out`, `cancelled` or `failed` with
    `Scheduler.finish`, which releases the lease. A run that left no report marks the stack `NEEDS_ATTENTION`
    (unless it was a `parallel` plan); a phase that never started its executor only fails. A success refused because
    the lease was lost becomes `failed` (`lease-lost`). An executor still running after 20 checks is given up on: the
    stack is marked and the job ends, since the lease would expire anyway.
  - **`approval` is required (decided 2026-12-24, fail-closed, permanent).** Every stack entry states either
    `approval: none` (applies need no approval; `apply:create` suffices) or a policy; an entry with neither is refused
    at `stacks.<name>.approval` when the registry is validated. Only `approval: none` arms at once.
  - **Gate** (S7, see [The gate (S7)](#the-gate-s7)): a stack with `approval: none` and without credential slots
    arms its plan at once (`approval.met`, `credentials.met`) and an `auto` job queues its apply phase; a policy
    opens the gate and waits in **GateWait** for decisions; **Notify** delivers approval and job events.
  Every step is idempotent under the engines' retries.
- **State machine** (`stateMachineDefinition`, JSONata ASL, snapshot-tested): Init, Prepare, a Route Choice on
  `next`, WaitForLease and its Wait, BeforeRun, a Choice on the executor key, `Run_<key>` (a Parallel of the
  `ecs:runTask.sync` task, with `TimeoutSeconds` from the state and the Arguments of `executor-ecs`'s
  `toStatesParameters(runTaskRequest(settings, STATE_MACHINE_RUN))`, which always ends in a Fail state so the Watch
  branch is aborted, and the Watch loop), Finalize with its Wait, Gate, GateWait
  (`lambda:invoke.waitForTaskToken`, S7), Notify (S7), Done. Every Task and the Parallel catch
  `States.ALL` into Finalize; Finalize retries ten times and then fails, leaving the lease to its expiry. A Lambda
  executor's `Run_<key>` runs `lambda:invoke` (a synchronous `RequestResponse` invocation with `executor-lambda`'s
  `statesInvokeArguments`, S9) in place of `ecs:runTask.sync`; neither has a Retry. CodeBuild executors are refused
  (`stateMachineIssues`, at `executors.<key>`): see [Executors not supported](#executors-not-supported).
- **`orchestrator-sfn`**: `StartExecution` named by the job ID with `{ jobId }` as input (`ExecutionAlreadyExists`
  is the same job's), `SendTaskSuccess` or, for an outcome `{ failure: { error, cause } }`, `SendTaskFailure`
  (`TaskTimedOut` is `conflict`, `TaskDoesNotExist` and `InvalidToken` `not-found`), `StopExecution`
  (`ExecutionDoesNotExist` is a no-op); JSON 1.0 over fetch and SigV4. Module `step-functions` (S6c, below).
- **`orchestrator-inprocess`**: the same steps with timers in the standalone process (`long-lived-process`,
  `shared-process-state`); workflows do not survive the process.
- **Cancellation.** Stopping a Step Functions execution runs none of its Catch blocks, so the API stops a workflow
  only when its job holds no lease (the job is `cancelled` at once and the workflow stopped). A leased job gets
  `cancelRequested` (`Scheduler.requestCancel`); its Watch step cancels the executor, the runner's graceful stop
  reports `CANCELLED`, and Finalize records it.
- **The API** (Bearer JWS, `api` entry point): `POST /v1/stacks/{stack}/jobs` (`plan:create`, or `apply:create` for
  `apply` and `auto`), `GET /v1/jobs/{jobId}` (`stack:read`; the job without its runner inputs, and its runner
  records), `GET /v1/stacks/{stack}/queue` (`stack:read`), `POST /v1/jobs/{jobId}/cancel` (`job:cancel`; 200 at
  once, 202 for a running job), `POST /v1/stacks/{stack}/unlock` (`stack:unlock`). Requests are strict zod
  schemas; errors are `{ error: { code, message, issues?, jobId? } }`, 403 when no grant allows the request (also
  for an unknown stack, so stack names do not leak). A timeout is `min(request, stack.maxTimeout)`.
  `requireSourceShaClaim` is checked when an `apply` or `auto` job is accepted (the pinned commit must be the token's
  `sha`). Applies of stacks with credential slots need every slot filled (S8; `credentials-missing`, 409). A job whose
  workflow cannot be started is cancelled (503 with its ID). S7 adds `GET /v1/plans/{planId}/approval` and `POST /v1/plans/{planId}/decisions` (see
  [The gate (S7)](#the-gate-s7)), and the submission fields `carryOverFrom` and `tags`.
- **Idempotency.** A client may send `Idempotency-Key`. The job ID is then derived from the requester's canonical
  ID, the stack and the key (`k` and 40 hex digits of a SHA-256), the job records the request's digest, and a
  retry of the same request returns the same job (200) and starts its workflow again (idempotent); the same key
  with another request is 422 `idempotency-key-reused`. With a key, a workflow that could not start leaves the job
  queued for the retry.
- **Requirement rows.** `orchestrator` `start`, `signal` and `stop` for `api` and `dashboard`; `executor` `control`
  (`find`, `status`, `cancel`: `ecs:ListTasks`, `ecs:DescribeTasks`, `ecs:StopTask`; for Lambda no cloud access,
  `accessFreeCapabilities`, since they read and write the runner's records in the store) for `steps`. Starting
  runners is the workflow engine's: on AWS the state machine's execution role holds each executor's `run` policy
  (ECS: `ecs:RunTask`, `iam:PassRole` of the task and execution roles; Lambda: `lambda:InvokeFunction` on the runner
  function), `ecs:StopTask`, `ecs:DescribeTasks`, `events:PutTargets`, `events:PutRule`, `events:DescribeRule` on
  `StepFunctionsGetEventsForECSTaskRule` and `lambda:InvokeFunction` on `steps`; the `step-functions` module builds
  it, since rows grant function roles only.

### The Lambda executor (S9)

`packages/adapters/executor-lambda`, `packages/runner/src/lambda.ts` and `handover.ts`, modules `lambda-runner` and
`runner-job-role`. Decided in S9 where the above was silent (the 840 s cap and the refusal without fallback below
confirmed by the user on 2026-12-25):

- **The runner image as a Lambda container image.** The image's entry point is unchanged: with
  `AWS_LAMBDA_RUNTIME_API` set it is a Lambda runtime (the runtime API at `2018-06-01`, one invocation at a time;
  https://docs.aws.amazon.com/lambda/latest/dg/runtimes-api.html). The payload is `runnerInvocationSchema` (`jobId`,
  `stack`, `planId`, `phase`, `runId`), so the function's environment must not set `SEIFERT_JOB_ID`,
  `SEIFERT_STACK` or `SEIFERT_PLAN_ID`. The response is `{ status, issues }`; the job's outcome is still the report.
  The runner clears its work root (`/tmp/seifert`) before and after each invocation, since a warm execution
  environment keeps `/tmp`.
- **The state machine invokes synchronously** (`lambda:invoke`, `RequestResponse`): the Task state ends when the
  invocation does, Lambda does not retry it, and no API could report on an asynchronous one. The adapter's own
  `start` (in-process engines only) is an asynchronous `Invoke` (`Event`); the module sets no asynchronous retries and
  a 60 s maximum event age.
- **Timeouts.** The function's timeout is `maxTimeoutSec` plus the exit grace (60 s), at most 900 s, so
  `maxTimeoutSec` is at most 840 s (14 minutes, not 15): the registry refuses a longer `stacks.<name>.maxTimeout` on
  a Lambda executor. The runner also stops gracefully before Lambda's own deadline for the invocation
  (`Lambda-Runtime-Deadline-Ms` less the cancel grace and 30 s). `minBackstopMarginSec` is 240 s: the exit grace
  (60 s), the cooperative stop below (a 10 s poll, a cancel grace of at most 90 s, the 10 s kill grace, the report:
  120 s) and Finalize's checks (60 s).
- **Phase claims.** The runner claims its phase in the store before any work (`RUN#<jobId>` / `START#<phase>`, with
  the request ID and Lambda's deadline, written once: `RunnerJournal.started`). A second invocation for a claimed
  phase (Lambda's at-least-once delivery) answers `DUPLICATE` and does nothing. Lambda has no API that lists or
  describes an invocation, so the executor's `find` and `status` read these records: a claimed run without a report
  is `running` until Lambda's deadline for it has passed (then `stopped`, `function-timeout`), `stopping` once a stop
  request exists, `stopped` once the phase's report exists; there is no exit code. An unclaimed run the adapter
  invoked itself is `starting` for 5 minutes, then `gone`; `find` returns only claimed runs. A runner that starts
  after Finalize has ended its job refuses it (the job is no longer `RUNNING`).
- **Cancel is a stop request** (`Store.requestRunnerStop`, `RUN#<jobId>` / `STOP#<phase>`, the first one kept):
  Lambda has no API that stops an invocation. The runner looks for one right after it claims the phase and then every
  10 s, and takes the same path as SIGTERM (one SIGINT to Terraform, the hard stop after the cancel grace, the
  report). Lambda's function timeout is the hard stop behind it. So `gracefulCancel: true` holds while the runner is
  alive and reachable to its store; a runner stuck before its claim is ended by the function timeout.
- **Storage and file system.** Lambda's root file system is read-only; `/tmp` is the function's ephemeral storage,
  `ephemeralStorageMiB` 1024 to 10240 (4096 by default; Terraform's data directory holds a copy of every provider),
  stated as `ephemeralDiskGiB` (whole GiB). The image must be in ECR, pinned by digest.
- **Base credentials: handed over, then checked.** Lambda gives the function role's credentials to the runtime as
  `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`. Terraform's environment never has them (the
  allow-list), but Terraform's `file()` reads `/proc/<pid>/environ` of any process with its uid, and every process in
  the execution environment has one uid. Verified (`scripts/verify-runner-environ.mjs`, the runner image): a plan's
  outputs carry the values of the runner's environ, of its parent's and of PID 1's. So the runner (`handover.ts`,
  shared with ECS) first writes the three values to a 0600 file in a fresh 0700 directory under `/tmp`, re-executes itself
  (`process.execve`, Node 22.15 or later; same PID) without them, reads and unlinks the file before anything else
  runs, and then refuses to start (`Runtime.CredentialsExposed`, an init error) while any `/proc/<pid>/environ` it
  can read still holds one of them. Terraform can read exactly what the runner can, so this check, made on the real
  platform at every start, is what the claim rests on: Lambda's own process tree (whether its init keeps them in a
  readable environ) was not observed. Under the Lambda Runtime Interface Emulator the check refuses (the emulator,
  PID 1, holds them); under an init that keeps none it passes and the runner serves invocations
  (`scripts/verify-lambda-runtime.mjs`). **If real Lambda's init keeps them readable, the Lambda executor cannot run
  at all; there is no fallback** (confirmed 2026-12-25).
- **The Lambda metadata endpoint** (`AWS_LAMBDA_METADATA_API`, `AWS_LAMBDA_METADATA_TOKEN`) serves the Availability
  Zone ID only (https://docs.aws.amazon.com/lambda/latest/dg/configuration-metadata-endpoint.html); Terraform's
  allow-list strips both.
- **Requirement rows and modules.** `control` needs no cloud access (the runner's records, which `steps` may read
  and write); `run` is `lambda:InvokeFunction` on the runner function, for the state machine's role. Module
  `lambda-runner`: the function `<deployment>-runner` (`package_type = Image`), its log group, a security group with
  HTTPS egress only (narrowable as ECS's), and its role (the base identity: logs, network interfaces, assuming the job
  role). No binding: `steps` gets the function's ARN in `SEIFERT_EXECUTORS`.

### Executors not supported

**CodeBuild is dropped** (decided 2026-12-25; not deferred). CodeBuild runs a buildspec's commands with a shell
(`env.shell` accepts `bash` or `/bin/sh` on Linux: https://docs.aws.amazon.com/codebuild/latest/userguide/build-spec-ref.html),
and "The Bourne shell (`sh`) must exist in build images ... CodeBuild needs `sh` to run build commands and scripts"
(https://docs.aws.amazon.com/codebuild/latest/userguide/troubleshooting.html#troubleshooting-sh-build-images). The
runner image has no shell, a defense the provisioner rules rely on (Terraform's `local-exec` runs `/bin/sh -c` by
default), and ECS Fargate already has no runtime limit, so CodeBuild would add nothing ECS lacks. A deployment naming
`executor-codebuild` is refused at `executors.<key>` by the aws platform and by `orchestrator-sfn`
(`UNSUPPORTED_EXECUTORS` in `core/executor.ts`, with that reason); there is no `executor-codebuild` package and no
`codebuild-runner` module.

### Several executors (S9)

- **One job role, shared by every executor, owned by `runner-job-role`** (decided in S9, confirmed 2026-12-25). The
  runner's job role is no longer `ecs-runner`'s: the
  platform's module (`lambda-app`) creates it through `runner-job-role`, named `<deployment>-runner-job` as before
  (so `kms-vault`'s `runner_role_suffixes` and every target account's `target-roles` are unchanged), trusting the
  `base_role_arn` of every executor (the ECS task role, the Lambda function's role) with the same tag conditions,
  and holding the runner role's derived policies and the target-role assumption. The executor modules name it (no
  module depends on another for it). Per-executor job roles were the alternative: each target account would have
  to trust every executor's role and the vault's key policies list each.
- **At most one executor per adapter per deployment** (confirmed 2026-12-25). The aws platform composes at most one
  `executor-ecs` and one `executor-lambda`
  (refused at `executors.<key>`): each module names its resources after the deployment (`<deployment>-runner` is the
  cluster and the function). The `steps` function's environment holds every executor's settings
  (`SEIFERT_EXECUTORS`) within Lambda's 4 KB; the example's two executors fit, a third of the same size would not.
- **Margins.** The deployment's `backstopMargin` must cover every executor's `minBackstopMarginSec` (named per
  executor at `backstopMargin`); the registry already checks each stack against its own executor's.
- **The state machine** chooses `Run_<key>` by the stack's `executor` (`RunOn`), with `ecs:runTask.sync` or
  `lambda:invoke` by adapter; the execution role holds every executor's `run` policy. The example deployment has an
  `ecs` and a `small` (Lambda) executor; `shared-dns` runs on `small` with `maxTimeout: 14m`.

## Authentication

The model is errtraq's, with the verifier, grant matcher and proxy verification forked from it.

- **JWT only.** Every API caller sends `Authorization: Bearer <JWS>`. There are no opaque API tokens.
- **Issuers.** The deployment trusts a list of issuers (`issuers`, at most 20, distinct). A token is verified by the one
  entry whose `issuer` equals its `iss`, with that entry's keys and rules only; an unknown `iss` is a 401. Each entry has
  `audience` (required), `jwksUri` or `jwks` (discovery by default), `algorithms` (RS256, ES256, PS256; never `none` or
  `HS*`), `maxLifetimeSec`, `clockSkewSec` and `notBefore`. Presets: `github-actions`, `gitlab`, and `seifert` (tokens
  Seifert signs itself, later).
- **Verification** is WebCrypto only. Keys are cached per instance for the response's max-age (clamped 5 min to 24 h); an
  unknown `kid` refetches at most once, fetches are limited to one per 60 s, and failures fail closed.
- **Identity-aware proxies** (`proxyAuth`, dashboard entry point only): presets `aws-alb` (bound by `signer`, the ALB
  ARN), `aws-verified-access` (new in Seifert), `google-iap`, `cloudflare-access`, `pomerium`, `generic`, and `dev`
  (S10: the standalone platform's development proxy only). The proxy
  source is tried first and a failed assertion is final (no fallback to Bearer). The dashboard entry point refuses Bearer
  tokens; the API entry point refuses proxy assertions.
- **The AWS presets against the documentation (S10, documentation only, not a real instance).** `aws-alb`
  (https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html): header
  `x-amzn-oidc-data`, ES256, the key at `https://public-keys.auth.elb.<region>.amazonaws.com/<kid>` (GovCloud keys
  are in S3 buckets: `keyUrl` covers them; China is not documented), `signer` the load balancer ARN, `exp` in the
  JWT header (errtraq saw it in the payload too, 119 s), base64url with padding, the payload the IdP's user info
  claims (no `iat` or `auth_time` documented), `SessionTimeout` 7 days by default: all as the preset assumes.
  `aws-verified-access` (https://docs.aws.amazon.com/verified-access/latest/ug/user-claims-passing.html): header
  `x-amzn-ava-user-context`, ES384, the key at `https://public-keys.prod.verified-access.<region>.amazonaws.com/<kid>`,
  `signer` the instance ARN, `exp` in the JWT header (120 s): as the preset assumes; but `iss` is a header field (the
  trust provider) and `aud` sits inside `additional_user_context`, so `proxyAuth.issuer` and `proxyAuth.audience`
  are refused for this preset (S2 checked them as top-level claims, which would have failed every assertion), and an
  IAM Identity Center trust provider nests the user under `user` (`user.email.address`, `user.email.verified`, which
  the email rule's `claim` and `verified` paths name). Whether signatures are raw `r||s` is not documented for either
  (errtraq's real ALB verified with JOSE `r||s`).
- **GitHub Actions** obtains a token from `ACTIONS_ID_TOKEN_REQUEST_URL` with the deployment's audience (the workflow needs
  `permissions: id-token: write`). Humans on the CLI use their IdP's device-code flow.

### Principals

A verified credential becomes a `Principal`:

```ts
{ kind: "oidc" | "proxy" | "seifert", issuer, subject, canonicalId, actor: "human" | "ai" | "workload" | "unknown", claims }
```

- **Rules are per source.** Each `issuers[i]` entry and `proxyAuth` carries its own `grants`, `actors` and
  `canonicalId`. There is no deployment-wide list, so one issuer's claims (a GitLab namespace anyone can create, say)
  can never satisfy rules written for another.
- **`canonicalId`** comes from the source's rule, one of:
  - `{ type: "email", claim?, verified? }`: `email:<address>`, NFC-normalized and lowercased, only for a verified
    address (the `verified` claim is `true`, or the proxy sets `assumeEmailVerified`);
  - `{ type: "claim", claim, prefix }`: `<prefix><value>` for a non-empty string or safe integer. The prefix is a
    lowercase namespace and a colon (`gha:repo/`) and may not be `email:`, so no claim rule can forge an email ID.

  Defaults: `github-actions` `gha:repo/<repository_id>`, `gitlab` `gitlab:project/<project_id>`, `seifert` the `sub` as
  is (it is already a canonical ID), `google-iap`, `cloudflare-access` and `pomerium` the email rule. Every other source
  must configure one. A missing or unusable claim is a 401; nothing falls back to `sub`. The same person signing in
  through the CLI and through the IAP gets the same `canonicalId`, so separation of duties holds across channels. Audit
  records keep both the canonical ID and the raw claims. A proxy principal's `issuer` is `proxy:<preset>`.
- **`actor`** comes from the source's `actors` rules (grant-style claim matches, each naming an actor). **The first
  matching rule in list order wins**; no match is `unknown`. A rule may assign `unknown` to carve a principal out ahead of
  a broader rule. `github-actions` and `gitlab` default to `workload` for every token; explicit `actors` replace the
  default. A principal's own claims never declare its actor. An `unknown` principal cannot approve. **Decided in
  S7: a `workload` principal never counts towards an obligation either**; only `human` and `ai` principals do.
- **Groups** may be missing from proxy assertions. An optional directory resolver (Google Directory, Okta, Entra Graph)
  adds them with a short cache; the audit log records which claims were resolved rather than asserted. (S10: the
  `DirectoryResolver` port in `core/directory.ts`, called by the authenticator after the canonical ID and before
  grants and actors; `proxyAuth.directory: { type: static, claim?, members }` is the only resolver built; resolved
  values are only added, never removed; `Principal.resolvedClaims` and the snapshot's `resolvedClaims` name the
  claims that gained a value. The IdP adapters are Later, since the IdP is an open question.)

## Authorization

Grants use errtraq's matching rules: `claim` (a key or a path of at most 5 segments) and `value` (string, number or
boolean), exact and type-strict, no wildcards; an array claim matches when it contains the value; `all` adds further
conditions; `email` matches case-insensitively and only when verified. Grants belong to an issuer or to `proxyAuth`
(see [Principals](#principals)). Claim path segments `__proto__`, `constructor` and `prototype` are refused.

- A verified principal that matches **no grant** is refused with **403** at authentication.
- Matching grants are unioned **per stack**: for a stack, only the scopes of grants naming it (or `*all`) count, so one
  grant's scopes never spill onto another grant's stacks. Implications are transitive.

```ts
// issuers[i].grants (or proxyAuth.grants)
grants: [
  { claim: "repository_id", value: "123456789", stacks: ["prod-network"], scopes: ["plan:create"] },
  {
    claim: "repository_id", value: "123456789",
    all: [
      { claim: "ref", value: "refs/heads/main" },
      { claim: "environment", value: "production" },
      { claim: "job_workflow_ref", value: "org/infra/.github/workflows/apply.yml@refs/heads/main" },
    ],
    stacks: ["prod-network"],
    scopes: ["apply:create"],
  },
  { claim: "groups", value: "platform-admins", stacks: ["*all"], scopes: ["stack:read", "job:cancel", "stack:unlock"] },
]
```

`stacks` lists exact stack names; the reserved token `*all` means every stack. Policy should match on immutable claims
(`repository_id`, `repository_owner_id`), not names that can be renamed and taken over.

Scopes:

| Scope | Allows | Implies |
|---|---|---|
| `stack:read` | Stack status, jobs, plans (redacted), approval matrices, audit for the stack | |
| `plan:create` | Submit plan jobs | `stack:read` |
| `apply:create` | Submit applies of approved plans, and `auto` jobs | `stack:read` |
| `plan:review` | Read the full review bundle, including AI verdicts and per-obligation scopes | `stack:read` |
| `plan:approve` | Approve, reject or withdraw (eligibility per obligation is checked separately) | `plan:review` |
| `credentials:supply` | Fill credential slots (eligibility per slot is checked separately) | |
| `job:cancel` | Cancel a job | `stack:read` |
| `stack:unlock` | Clear `NEEDS_ATTENTION` and run a force-unlock job | never implied |
| `stack:admin` | Extend approval timeouts and other administrative actions | never implied |

Extra rules for applies from GitHub Actions: a stack may set `requireSourceShaClaim`, in which case the pinned commit SHA
must equal the token's `sha` claim, so a workflow can only apply the commit it is running on.

## Stack registry

Stacks are defined server-side, never in requests. The registry is a document compiled and validated by the CLI from
its source (TypeScript or YAML in an admin-owned repository) and delivered as a content-addressed S3 object by the
deployment's generated Terraform. A registry change is therefore a change to Seifert's own deployment, and it goes
through the same review and apply process as any other stack (see [Self-management](#self-management)). Issuers,
`proxyAuth` and `actors` live in the deployment config and travel as environment values, subject to the same size
budget check as errtraq's.

A stack entry:

```yaml
prod-network:
  source: { type: github, repoId: 123456789, repo: org/infra, path: envs/prod/network, scope: envs/prod }
  # or: { type: s3, bucket: infra-src, key: prod/network/stack.tar.gz }
  generator: null                  # or { tool: errtraq, version: "x.y.z", stackFile: deploy/stack.ts, lockFile: deploy/.terraform.lock.hcl }
  terraform: { version: "1.10.5" }
  executor: ecs
  maxTimeout: 45m
  queueTimeout: 10m
  target: { accountId: "111111111111", region: ap-northeast-1, roleArn: arn:aws:iam::111111111111:role/seifert-target }
  planAccess: { roleArn: arn:aws:iam::111111111111:role/seifert-plan }     # read-only
  variables: { image_tag: { type: string, pattern: '^v\d+\.\d+\.\d+$' } }   # the only inputs a request may set
  providers: { allow: [] }         # added to the deployment default
  provisioners: { mode: exclude, allow: [] }
  preconditions: { ... }
  approval: { ... }                # required: none, or a policy (see Approvals)
  credentials: { slots: [] }
  plans: serialize                 # | parallel | coalesce
```

`core/stack-registry.ts` parses entries (S4): names follow the DNS-label rule above, durations are a whole number of
`s`, `m`, `h` or `d` (`queueTimeout` defaults to `1h`), `terraform.version` must parse and allow the runner image's
Terraform, `executor` must name a deployment executor whose `maxTimeoutSec` covers `maxTimeout`, credential slots are
parsed as in [Approver-supplied credentials](#approver-supplied-credentials) (S8, at most 8), and `variables` declare
`type` (`string`, `number`, `bool`) with optional `pattern` (matched in full), `enum`, `minimum`, `maximum` and
`maxLength` (default 1024). A request may set only declared variables; the scheduler checks them at submission and the
runner again. `source` and `generator` are parsed by `core/sources.ts` (S5, see [Sources](#sources)). `approval` is
required: `none` or a policy object, and an entry without it is refused at `stacks.<name>.approval` (S6c); the policy
is parsed by `core/approval-policy.ts` (S7, issues at `stacks.<name>.approval.<path>`), and an obligation named by
`providers.allow[].requireObligation` or `provisioners.allow[].requireObligation` must exist in it.

- `source.type` is a key of the deployment's `sources`; that selection's manifest (`capabilities.sourceKind`) decides
  the kind. Without the deployment (`RegistryOptions.sources` absent) the type must itself be `github` or `s3`.
- `github`: `repoId` (the identity), `repo` (`owner/name`, where the API is asked), `path`, optional `scope`.
- `s3`: `bucket` (no dots), `key` of one `.tar.gz` or `.tgz` object, `path`, optional `scope`. The form with
  `prefix` is refused at `stacks.<name>.source.prefix`: a prefix of many objects cannot be pinned by one
  `versionId`. The key must lie inside one of the selection's `locations`, under `<prefix><stack name>/` (S6c), so
  the runner's `fetch` policy is scoped to its job's stack (`<prefix>${aws:PrincipalTag/seifert:stack}/*`).
- `path` is the root module (or the generator's working directory); `scope` is what the runner extracts, `path`
  by default (confirmed 2026-12-23: extracting less is safer), or an ancestor of it when the root calls local modules
  elsewhere in the repository; without it such an `init` fails.
- `preconditions.allowedRefs` and `requireSourceShaClaim` apply to GitHub sources only and are refused otherwise.
- `generator`: `null`, or `{ tool, version, ... }` for a tool the runner image ships; unknown tools are refused at
  `stacks.<name>.generator.tool`, a version the image does not ship at `.version` (`RegistryOptions.generators`).

## Sources

Requests reference a stack and a `ref` or `sha`. They never carry a URL, a path or code. This matters because the runner
holds the target's credentials: if a client could choose the source, it could run arbitrary Terraform with them.

- **Resolution at submit time.** The API resolves the reference to an immutable version and stores it on the job:
  - GitHub: ref to commit SHA through a GitHub App installation token, read-only, scoped to the registered repository.
  - S3: key to `versionId`; the bucket must have versioning enabled and the stack's archive key is fixed.
- **Fetch in the runner.** The workflow mints a fresh installation token once the job holds the lease (the BeforeRun
  step, not Prepare: a token lasts an hour and the queue wait may be longer) and stores it encrypted by the vault
  under the job's encryption context on the job record; the runner decrypts it, fetches the tarball at the pinned SHA,
  and verifies the content hash against the job record.
- **Applies** reuse the pinned source of the plan they apply.
- **Generators.** A stack may declare a generator step, pinned in the registry: the runner pulls the source, runs the
  generator in the sandbox (for example `errtraq infra generate` on an errtraq stack file), and plans the generated root.
  The generator's version is part of the plan record. Errtraq never runs `terraform apply`; this is how Seifert applies
  errtraq deployments.

### The Source port and its adapters (S5)

`core/sources.ts`, `packages/adapters/source-github-app`, `packages/adapters/source-s3`, contract suite
`testing/source-contract.ts`.

- **Port.** `resolve(stack, { ref?, sha?, versionId? }, { allowedRefs? }) -> PinnedSource` (`api`, at submission),
  `mint(pinned) -> { token, expiresAt } | null` (`steps`, at Prepare), `fetch(pinned, access) -> { format: "tar.gz",
  body, stripTopLevel }` (runner). Errors are `SourceError`s with a code (`invalid`, `not-allowed`, `not-found`,
  `not-pinned`, `denied`, `too-large`, `corrupt`, `unavailable`) and a path. A `PinnedSource` is
  `{ kind: github, type, repoId, repo, ref, sha, path, scope, digest? }` or
  `{ kind: s3, type, bucket, key, versionId, path, scope, digest? }`; `fetch` parses its argument with that schema
  and refuses anything else (`not-pinned`: a branch name or short SHA, an S3 version `null`) before any request.
- **Requests.** GitHub: a fully qualified `ref` (`refs/heads/<b>` or `refs/tags/<t>`, git's ref-name rules) is
  required, and must be in `allowedRefs` when set; an optional `sha` must be the ref's head or an ancestor of it
  (the compare API: `status: ahead` and the merge base equal to it). A bare SHA is never enough: GitHub serves
  commits of any fork in the network through the parent repository's API. S3: no ref or SHA; an optional
  `versionId`, else the current version.
- **GitHub identity.** Every installation token is minted with `repository_ids: [repoId]` and `permissions:
  { contents: read }`, and refused if GitHub grants anything else (beyond `metadata: read`) or other repositories.
  A repository re-created under the registered name is therefore invisible to it; `resolve` also requires the name to
  answer with `repoId`, and treats a redirect (a rename) as an error that names the registry. The App JWT is RS256
  over WebCrypto (`iat` 60 s back, `exp` 9 minutes ahead), from the PEM GitHub issues (PKCS#1, wrapped into PKCS#8)
  read through the `SecretSource`; one selection is one App installation (several owners need several `sources`
  keys). `fetch` calls the tarball endpoint with the minted token and follows one redirect to an allowed archive host
  (`codeload.github.com`) over HTTPS without the token.
- **S3.** `resolve` requires the bucket's versioning to be `Enabled` (`GetBucketVersioning`) and the object to have a
  real version ID (an object written while versioning was off has the version `null` and can be overwritten); a
  delete marker is `not-found`. `fetch` reads `?versionId=` only and checks the answer carries that version. Requests
  are SigV4-signed with `seifert-aws-signing`; there is no AWS SDK.
- **Limits.** Adapters bound the compressed archive (`maxArchiveBytes`, 256 MiB by default); S3 refuses an oversize
  object already at `resolve`.
- **Requirement rows.** `source-github-app`: `resolve` and `mint` are `secretsmanager:GetSecretValue` on the App key
  secret (`infra/modules/aws/github-app-secret`); `fetch` needs no cloud access. `source-s3`: `resolve` is
  `s3:GetBucketVersioning` on the buckets and `s3:GetObject`, `s3:GetObjectVersion` on the location prefixes
  (`infra/modules/aws/s3-source`); `fetch` is `s3:GetObjectVersion` only; `mint` needs nothing. A manifest lists such
  capabilities in `accessFreeCapabilities`, so an IAM platform accepts their `null` policy.
- **Content digest.** "The content hash on the job record" is `treeDigest` (`sources.ts`), computed by the runner
  over the extracted scope: the SHA-256 of `seifert-tree-v1` and one JSON line per file (`[path, "f", sha256,
  executable]`) or symlink (`[path, "l", target]`), sorted by UTF-8 path; directories, owners and timestamps do not
  count. It is not a hash of the archive bytes, because GitHub generates tarballs on the fly and does not promise
  identical bytes for one commit. The plan job reports it (`PlanResult.sourceDigest`), the scheduler stores it on the
  plan record's `source.digest`, an apply job carries its plan's pinned source with it, and the runner refuses an
  apply whose fetched tree differs (or that has no digest). Nothing is obtainable at resolve time that the runner
  could check against the extracted tree.
- **Scheduler.** With `SchedulerOptions.sources` (by `sources` key) and a stack with a `source`, `submit` resolves
  plan and auto jobs and stores `source` on the job (`sha` is `pinnedVersion`: the commit or the version ID, so
  coalescing and `lastAppliedSha` keep working). An apply takes its plan's `source` and refuses a request naming
  `ref`, `sha` or `versionId`. `plan.completed` must carry the digest when the job has a source. Resolution happens
  before the store is touched, so a refused source leaves no job.
- **Extraction (runner, `archive.ts`).** A strict reader of gzip-compressed ustar with pax (`path`, `linkpath`,
  `size`) and GNU long names, over `node:zlib`, no tar library. Refused: absolute paths, `..`, empty segments,
  backslashes, control characters, invalid UTF-8, over-long or over-deep paths (from any header); devices, FIFOs,
  sparse and unknown entry types; global pax headers that set a path or size; two metadata headers for one entry;
  duplicate paths and paths under a file or a symlink; absolute symlinks and symlinks that resolve (following the
  archive's own symlinks, as the kernel does: `s -> .` then `t -> s/../x` escapes) outside the scope; hardlinks to
  anything but a regular file extracted before them (they become copies); more than 50 000 entries, a file over
  256 MiB, over 1 GiB of file data or a decompressed stream past its bound; bad checksums, truncation, and non-zero
  bytes after the end marker. Files are created with `O_EXCL | O_NOFOLLOW` and symlinks only after every file.
  GitHub's top-level `<owner>-<repo>-<sha>/` is stripped; entries outside `scope` are read but not written.
- **Runner order.** The pinned source must match the stack's registry entry (`pinnedSourceIssues`) before the fetch;
  the source token is a known secret for redaction; then extraction and the digest check, then the generator, then
  the credentials endpoint, the pre-init checks and `init`.
- **Generators are disabled (decided 2026-12-23).** A generator executes repository code (errtraq's stack file is
  TypeScript), and inside the runner's container that code could read the runner's own credentials (`/proc/<ppid>/environ`
  on Lambda, the task-role endpoint on ECS, which a uid drop does not hide). The runner image ships no generator, so
  the CLI passes `generators: {}` and every `generator` is refused at validation. Generators move to "Later", as a
  separate executor run with no cloud credentials beyond writing its own artifact prefix; the plan job then takes the
  generated root, checked by its digest. errtraq packaging (its packages and `errtraq build` output) is decided then.
  The mechanism below stays as the in-runner half of that design.
- **Generators.** Supported by the mechanism: `errtraq` (`{ tool: errtraq, version, stackFile, lockFile? }`, paths relative to
  `path`). The tool would be baked into the image at the versions stacks may pin (Later: packaging) and run as an
  absolute executable with fixed arguments (`infra generate --stack <file> --out <dir> --module-source vendor`), no
  shell, under the deadline supervisor, with an environment built from nothing (`PATH` its own directory, scratch
  `HOME` and `TMPDIR`, `LANG`, `NO_COLOR`) and its output through the secret scanner. It runs before the credentials
  endpoint starts, so no target credentials exist yet. Its output root is digested (special files and symlinks out of
  it are refused); the plan record keeps `{ tool, version, digest }`, and an apply regenerates and refuses a root
  with another digest. `lockFile` is copied into the generated root (refused if the generator wrote one too).

## Jobs, queueing and concurrency

DynamoDB, single table:

| Item | Key | Purpose |
|---|---|---|
| Job | `JOB#<id>` | Status, version, principal snapshot, stack, pinned source, effective limits, artifact pointers, warnings |
| Queue entry | `STACK#<name>` / `Q#<submittedAt>#<id>` | FIFO order per stack |
| Lease | `STACK#<name>` / `LEASE` | `jobId`, `expiresAt`, `fencingToken` (monotonic) |
| Stack state | `STACK#<name>` / `STATE` | `NEEDS_ATTENTION`, last applied SHA, excluded-changes count |
| Plan | `PLAN#<id>` | Hashes, change-set and per-obligation fingerprints, tier, obligations, approval state, `valid` |
| Approval | `APPROVAL#<decisionId>` | Append-only decision records |
| Credential | `CRED#<planId>#<slot>` | Vault ciphertext, plan job, principal, caller ARN, mode, account, expiry; TTL at expiry |
| Audit | `AUDIT#<stack>` / `<ts>#<id>` | Append-only, exported to S3 with Object Lock |
| Runner records | `RUN#<jobId>` / `P#…`, `W#…`, `A#<name>`, `REPORT#<phase>`, `START#<phase>`, `STOP#<phase>` | The runner's progress, warnings, artifact pointers and report; its phase claim and stop requests (S9) |
| Valid-plan index | `STACK#<name>` / `PLAN#<planId>` | The stack's plans in state `valid`, for staleness |
| Decision index | `PLAN#<planId>` / `D#<ts>#<decisionId>` | The plan's decisions in order (a copy of each record) |
| Drop code | `DROP#<sha256 of the code>` / `DROP` | A dashboard drop code (S10): plan, slot, plan job, the supplier it was issued to, expiry; TTL at expiry, deleted when redeemed |

Facts of the layout (S4, `packages/adapters/store-dynamodb`, `core/store.ts`):

- Items without a sort key in the table above use a fixed one (`JOB`, `PLAN`, `APPROVAL`, `CRED`). There is no
  secondary index: every access is a key read or a consistent query of one partition. The credential TTL
  attribute is `ttlEpoch` (epoch seconds; `TTL` is a DynamoDB reserved word), and reads ignore expired records
  because TTL deletion lags. Key components are never encoded: IAM matches them literally.
- The runner's records live under `RUN#<jobId>`, not on the job item, so `dynamodb:LeadingKeys` can let the
  runner write them (`RUN#<tag>`) and read its job (`JOB#<tag>`) without any way to write the job's status,
  version or fencing token. The orchestrator copies what it needs onto the job.
- Every write set is one `TransactWriteItems` with a `ClientRequestToken`, so retries are idempotent. The
  `Store` port is a list of typed conditional operations (`Store.transact`); the scheduler in `core` builds
  them, so adapters only map them.
- Stack names follow one rule in the registry and in grants: a DNS label (`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`).

- **Serialization.** Only the head of a stack's queue may take the lease, by conditional write
  (`attribute_not_exists OR expiresAt < now`). `expiresAt` is set to the job's hard deadline plus the backstop margin at
  acquisition, so no heartbeat is needed: the deadline is known in advance. The margin is the stack's
  `backstopMargin` (at least `1m`), else the deployment's default of 10 minutes; the job records the margin it was
  submitted with. The lease item is never deleted:
  release removes the holder and keeps the token, and the write also requires the token it read
  (`fencingToken = :seen`), so tokens grow by one per grant. The acquisition is one transaction with the job's
  `lease.acquired` transition and the queue entry's removal. The head check is a consistent query before the
  write; DynamoDB cannot condition on "no earlier entry", so under clock skew between submitters FIFO order is
  by the queue keys visible at the time (mutual exclusion does not depend on it).
- **Taking over an expired lease** means its holder never released it, so its runner may have left the state lock
  held: the stack becomes `NEEDS_ATTENTION` (`lease-expired`) in the same transaction. A plan may still take the
  lease; an apply first marks the stack and then waits for the force-unlock job.
- **Fencing.** Every status write carries the fencing token. A runner whose lease has expired cannot overwrite newer
  state: the success events (`executor.started`, `plan.completed`, `apply.completed` and the like) need the lease
  still held with that token and unexpired; `failed`, `timed.out` and `cancelled` land after the lease is lost, so a
  dead runner's job can be closed. Leaving a leased status releases the lease in the same transaction, so the
  orchestrator must know the executor has stopped first.
- **Events.** Besides the obvious ones, the state machine (`core/job-state.ts`) has `gate.opened` (`PLANNED` to
  `AWAITING_APPROVAL`), `apply.queued` (an auto job's `ARMED` to `WAITING_LEASE` with phase `apply`) and `plan.applied`
  (a plan job's `ARMED` to `SUCCEEDED` once the apply job that applied it succeeds).
- **Plans** serialize by default. `parallel` runs plans with `-lock=false` outside the lease (they carry fencing
  token 0, which no lease has). `coalesce` replaces an older queued plan for the same SHA with the newer one: the
  older job is `CANCELLED` with `replacedBy`, and the newer one takes the older one's queue position. Applies always
  take the lease; an `auto` job's plan phase follows the stack's mode.
- **Staleness.** When an apply succeeds, every other `PLANNED` plan of the stack becomes `STALE` and its approvals stop
  counting (subject to [carry-over](#carry-over)). Terraform's own stale-plan check stays as a second guard. The stack
  state carries an apply generation that every successful apply bumps in its own transaction; a plan records the
  generation it was computed at and is current only while they match. So staleness takes effect atomically (also
  for a `parallel` plan that overlapped an apply); marking the plans and their jobs `STALE` afterwards is a sweep
  that is safe to repeat. An apply checks its plan is current at submission and again at acquisition. From the
  apply's commit on, a stale plan takes no decision, credentials or apply (409), whatever its job's status says. A
  plan job waiting at its gate shows `STALE` only when its gate next runs: at its next decision or wake, at most 6
  hours later (the sweep does not resume waiting gates; TODO).
- **Lost locks.** If a runner may have died while holding the Terraform state lock (hard timeout), the stack becomes
  `NEEDS_ATTENTION`. New applies are blocked until someone with `stack:unlock` clears it; clearing runs a force-unlock job
  with the lock ID the runner recorded. Applies are refused at submission and wait at acquisition; plans still run.
  So that a blocked apply does not hold up the plans behind it, a plan may then go past the apply-phase jobs ahead of
  it in the queue, but never past another plan or the `unlock` job; the acquisition is conditioned on the stack state
  it read, so once the attention clears the queue is strict FIFO again.
  The force-unlock job is the job kind `unlock` (apply phase); it is queued at position 0, is the only apply-phase
  job that may take the lease while the stack needs attention, and clears it when it succeeds. The runner
  (`runUnlockJob`, S6b) initializes the backend with the pinned source of the job that may hold the lock (the
  attention's job), with the target role, then runs `terraform force-unlock -force <id>`. Without a recorded ID it
  reads the one an `s3` backend holds (`backend-lock.ts`: the `<key>.tflock` object with `use_lockfile`, else the
  `dynamodb_table` item `LockID = <bucket>/<key>`, default workspace only, refusing custom endpoints); a backend that
  holds none means nothing is locked and the job succeeds. Other backend types fail the job, naming
  `unlock.lockId`. Change windows do not apply to it.
- **Runner writes.** The runner writes progress, warnings, artifact pointers and its report (outcome and lock state,
  one per phase, `REPORT#<phase>`: an `auto` job runs the runner twice) only, under `RUN#<jobId>`. Its IAM session is tagged with its job ID, and DynamoDB and S3 permissions are limited to
  that job's keys by `dynamodb:LeadingKeys` and prefix conditions on the tag. Status transitions belong to the
  orchestrator. Runner writes are not fenced: they touch only the runner's own job.
  **Decided (2026-12-24): the runner assumes a job role itself.** The executor passes `SEIFERT_JOB_ID`,
  `SEIFERT_STACK` and `SEIFERT_PLAN_ID` (none secret). The runner's base identity (task, function or service role) may
  only `sts:AssumeRole` plus `sts:TagSession` on the job role, and the job role's trust policy accepts only that base
  role and requires exactly the tag keys `seifert:job`, `seifert:stack`, `seifert:plan` (transitive: no). Every
  data-plane grant (`RUN#`/`JOB#` keys, blob prefixes, vault decrypt) is on the job role, scoped by the tags; the
  base role has none. The runner reads its job through the tagged session and refuses to run if the record's stack
  or plan differs from what it was given. The tags are self-asserted, so this confines runner bugs and anything that
  holds only the job session, not a fully compromised runner (which already holds target credentials; Terraform
  cannot reach the base credentials, see "Runner"). The session is role chaining (1 hour); the runner re-assumes
  before expiry from its base credentials.
  **Implemented (S6b; shared since S9).** The job role (module `runner-job-role`, called by the platform's
  `lambda-app` since S9; `ecs-runner`'s before) trusts only the executors' base roles (the ECS task role, the Lambda
  function's role), for `sts:AssumeRole` and
  `sts:TagSession`, with `aws:RequestTag/<key>` non-empty for each of the three keys, `aws:TagKeys` within them and
  no `sts:TransitiveTagKeys`; a base role may do nothing else (the Lambda function's role also writes its logs and
  manages its network interfaces), and the job role holds the runner role's derived policies
  (`SEIFERT_JOB_ROLE_ARN` in the task definition and the function's environment). The runner (`aws-session.ts`) names the session
  `seifert-<jobId>` (shortened to 64 characters), re-assumes a session with less than 10 minutes left, reads its job
  through it and refuses a record whose stack or plan differs (and reports the refusal, so Finalize does not assume
  a held lock). The plan role (`planAccess`, plan phase) or the target role (apply phase, `unlock`) is assumed from
  the job session with the same tags and `SourceIdentity` set to the requester's canonical ID, or, when that does
  not fit STS's 2 to 64 characters of `[\w+=,.@-]`, the ID with every other character replaced by `_` and 8 hex
  digits of its SHA-256 appended (`gha_repo_123_<hex>`). The job role may assume any role at the path
  `/seifert/<deployment>/` (in any account) with exactly its own three tags (`aws:RequestTag/<key>` equal to
  `aws:PrincipalTag/<key>`) and a SourceIdentity; the `target-roles` module creates the plan and target roles there in
  each target account, trusting only `<deployment>-runner-job` with the tags and a SourceIdentity (S6c). The aws
  platform refuses a registry role outside that path or outside the stack's `target.accountId`.

Statuses:

```
QUEUED → WAITING_LEASE → STARTING → RUNNING → PLANNED → AWAITING_APPROVAL → AWAITING_CREDENTIALS → ARMED → (apply job) → SUCCEEDED
terminal: FAILED | PRECONDITION_FAILED | TIMED_OUT | CANCELLED | STALE | REJECTED | APPROVAL_EXPIRED
          | CREDENTIALS_EXPIRED | NO_APPLICABLE_CHANGES
```

## Timeouts

Killing Terraform mid-apply can leave the state lock held and the state unwritten, so timeouts have three layers:

1. **Soft deadline in the runner** (`deadline - grace`, grace 2 min by default): SIGINT to Terraform. The first
   interrupt is graceful: in-flight operations finish, state is written, the lock is released.
2. **Hard deadline in the runner:** a second SIGINT, then SIGKILL to the process group. The runner records `TIMED_OUT`
   and whether the lock may still be held, with the lock ID.
3. **Backstop:** Step Functions `TimeoutSeconds` on the executor task, plus the executor's own limit (the Lambda
   function timeout), plus Finalize. ECS has no native limit. A stopped ECS task gets
   SIGTERM and, `stopTimeout` (120 s) later, SIGKILL (see
   [Vault, Blob, Executor and Orchestrator](#vault-blob-executor-and-orchestrator-s6a)).

   **What the AWS documentation says (checked 2026-12-24, documentation only, not verified against AWS):**
   - [Run a Job (.sync)](https://docs.aws.amazon.com/step-functions/latest/dg/connect-to-resource.html#connect-sync):
     a `.sync` task can be *aborted* when the execution is stopped, when another branch of a Parallel state fails,
     or when a Map iteration fails; "Step Functions will make a best-effort attempt to cancel the task", and may be
     unable to (missing IAM permission, a temporary outage). No promise is made for a task whose own
     `TimeoutSeconds` passes.
   - [Task state](https://docs.aws.amazon.com/step-functions/latest/dg/state-task.html): `TimeoutSeconds` makes the
     state fail with `States.Timeout`; the wait for a `.sync` job has no default timeout. The page says nothing
     about stopping the job when the state times out.
   - [ECS](https://docs.aws.amazon.com/step-functions/latest/dg/connect-ecs.html): `ecs:runTask.sync` needs
     `ecs:StopTask` and `ecs:DescribeTasks` (and the EventBridge rule permissions), and "you can only stop Amazon ECS
     tasks that were started by Step Functions". A non-empty `Failures` in the RunTask answer fails the state with
     `AmazonECS.Unknown`.

   So Step Functions stopping the task is not guaranteed on timeout, and only best effort on abort. The design does
   not depend on it: a timed-out or failed run goes to Finalize, which finds the run (`Executor.find`), cancels it
   while it still runs and releases the lease only once it has stopped; the executor run sits in a Parallel state
   beside the Watch branch, so a cancellation is the runner's graceful stop rather than an abort. The lease's
   `expiresAt` (deadline plus the backstop margin) remains the last resort: the margin should cover the exit grace
   (60 s), ECS's `stopTimeout` (120 s) and Finalize's checks: an executor states the least margin it needs
   (`minBackstopMarginSec`, ECS 240 s: 60 + 120 + 60 for four checks at 15 s; Lambda 240 s, S9: 60 + 120 for the
   cooperative stop + 60), and the registry compile refuses a
   stack whose margin (its own, else the deployment's `backstopMargin`) is below it, at `stacks.<name>.backstopMargin`
   (S6c).

```
effectiveTimeout = min(request.timeout, stack.maxTimeout, executor.maxTimeout, minOverSlots(credentialExpiry) - now - margin)
```

`queueTimeout` bounds the time spent waiting for the lease. `-lock-timeout` is passed to Terraform. The credential
term (S8) is applied when an apply takes the lease, with `margin` = 5 minutes (`CREDENTIAL_MARGIN_MS`); an armed
apply waits for the lease only until its slots' deadline (see [Credential slots (S8)](#credential-slots-s8)).

| Executor | Max runtime | Native hard limit | Notes |
|---|---|---|---|
| Lambda | 14 min (S9, 840 s, confirmed 2026-12-25) | function timeout (`maxTimeoutSec` + 60 s, at most 900 s) | small stacks; validation refuses `maxTimeout` above the executor's `maxTimeoutSec` (840 s at most); cancel is a stop request the runner polls |
| ECS Fargate | unlimited | none (Step Functions stops it) | default |

## Preconditions and safety checks

Preconditions come from the stack config. A request may only tighten them; the merge takes the strictest value of each.

**Before `init`:**

- The caller identity of the plan or target role is in the stack's account and region.
- The source SHA matches the job (and the token's `sha` claim when required); the ref is allowed.
- `.terraform.lock.hcl` is present. Every provider in it is on the allow-list, within its version range.
- A remote backend is configured (local state is refused: executors are ephemeral). (`NEEDS_ATTENTION` is the
  scheduler's: applies to such a stack are refused at submission and wait at the lease; plans still run.)
- Optional change windows (below) and required job tags. **Decided in S7:** a request may set `tags` (at most 16,
  keys `^[a-z][a-z0-9_.-]{0,63}$`, values 1 to 256 printable characters; a change ticket, say), which the job and
  its submission's audit event record; every key in the stack's (and the request's) `preconditions.requiredJobTags`
  must be set. The scheduler checks at submission (issues at `tags.<key>`) and the runner again before `init`.

**Change windows** (`preconditions.changeWindows`, `core/change-windows.ts`) are a list of policies, and every policy
must allow the job:

```yaml
changeWindows:
  - timeZone: Asia/Tokyo           # IANA name, read with Intl.DateTimeFormat
    phases: [apply]                # default [apply]; plan jobs are unrestricted unless listed
    cover: whole-job               # default; or start
    allow:                         # optional weekly windows in the zone's wall-clock time
      - { days: [mon, tue, wed, thu], start: "09:00", end: "17:00" }
      - { days: [fri], start: "22:00", end: "02:00" }    # an end at or before the start runs past midnight
    blackouts:                     # optional absolute ranges, ISO 8601 with Z or an offset
      - { start: "2026-12-28T00:00:00+09:00", end: "2027-01-04T00:00:00+09:00", reason: year end }
```

A policy allows an instant when it is inside one of its `allow` windows (if it has any) and inside none of its
blackouts; starts are inclusive, ends exclusive, `24:00` ends a day. `whole-job` requires every instant from the
job's start (the runner's clock) to its hard deadline to be allowed, so an apply that could run past a window's end is
refused at the start; `start` checks the start only. Times have minute precision and every current IANA offset is a
whole number of minutes, so checking each minute is exact, and DST follows the zone's rules (a wall-clock time
that does not exist on a day never occurs). The merge is a union of the stack's and the request's policies, so a
request can only add constraints.

**`init`:** `terraform init -lockfile=readonly`, installing providers only from the filesystem mirror in the runner
image (no `direct` installation); checksums are checked against the lock file. After init, the selected providers are
checked against the allow-list again.

**After `plan`** (on `terraform show -json`):

- `maxDestroy`, `maxReplace`, `maxChanges`; deny rules by type, address and action; allowed module paths;
  `expectNoChanges` (drift check).
- Provisioner rules (below).
- The plan JSON `format_version` must be one the zod schema in `core` knows; an unknown version is refused.

**Before `apply`:** the saved plan's SHA-256 must match the record; the plan-phase checks run again, so a tightened policy
still applies; the plan must not be `STALE`.

### Provider allow-list

- Exact source addresses with optional version ranges; no wildcards.
- The deployment default is `registry.terraform.io/hashicorp/aws`, `hashicorp/random`, `hashicorp/time`,
  `hashicorp/tls`, plus the built-in `terraform.io/builtin/terraform`. A stack adds others itself (`archive`, `null`
  and so on). `local` (it can read local files) can be added only with `requireObligation` naming one of the
  stack's obligations, which then applies to every plan whose lock file has the provider.
- **`http` and `external` are refused on every stack, with no exception** (decided 2026-12-25; no obligation can
  allow them). `external` runs any program in the image during `plan` (the runner's own `node` included), and `http`
  sends requests with headers of the configuration's choice, so either could call the runner's loopback credentials
  endpoint with the authorization token Terraform can read from its own environment, or the ECS task role's
  credentials endpoint. The deny rule is by namespace and type, on any host: `hashicorp/http`, `hashicorp/external`,
  OpenTofu's `opentofu/...` forks and the legacy `-/...` addresses, so a mirror or another registry serving them
  under those names is refused too (`isDeniedProvider` in `core/provider-allowlist.ts`). It is checked at registry
  validation (`stacks.<name>.providers.allow.<i>.source`), when the image's mirror is assembled from the defaults and
  every stack's list (`seifert build`), and again in the runner: a job record whose allow-list names one is refused,
  and the lock file, `init`'s provider selections and the plan's providers are checked against the deny rule before
  the allow-list. Providers offering the same capability under another namespace cannot be enumerated; the
  allow-list is exact-source, so such a provider is refused unless a stack lists it by its full source, and a
  reviewer of the registry must treat any such addition as what it is.
- A provider outside the list is always a rejection (`PRECONDITION_FAILED`, naming the provider and the module that
  requires it). There is no exclude mode for providers: Terraform cannot initialize without them, and providers such as
  `external` run code during `plan`.
- The runner image's mirror is built from the union of all stacks' allow-lists: `images/runner/providers/<set>/`
  holds a configuration and a lock file per provider set, every set is mirrored into one directory with
  `terraform providers mirror`, and the build then runs `init -lockfile=readonly` against the mirror for every set.
  A stack's lock file must name versions the mirror holds.

### Provisioners

All provisioners (`local-exec`, `remote-exec`, `file`) are prohibited by default. The check reads the configuration
recorded in the plan JSON, which covers every module, including remote ones. Provisioners cannot be produced by
`dynamic` blocks, so nothing in a resource block is hidden from it.

Verified in S1 against Terraform 1.15.8 (plan format 1.2): a resource's `provisioners` list carries only each
provisioner's `type` and `expressions`. **`when` is not exposed** in plan JSON, so the runner reads it from the
source (the source scan below). Without a usable scan, every provisioner counts as possibly both creation-time and
destroy-time.

**Source scan** (`core/source-scan.ts`, run by the runner after `init`). A hand-written, fail-closed reader of `.tf`
(native syntax: strings with `${}` / `%{}` templates and escapes, heredocs with HCL's end-marker rule, all three
comment forms, nested brackets) and `.tf.json` (a strict JSON reader that refuses duplicate keys). It reads only the
block structure: top-level `resource` and `removed` blocks and their direct `provisioner` blocks, with each
provisioner's type and `when` (absent or `create` is creation-time, `destroy` destroy-time, bare or quoted; anything
else is unknown, which counts as both). It covers every module the configuration instantiates, local and remote,
through `init`'s module manifest (`<TF_DATA_DIR>/modules/modules.json`), reading only directories inside the fetched
source or the data directory; the plan's module tree must be fully covered or the scan is not used. Anything it cannot
read with confidence fails the whole scan, and a failed scan means "unknown": the conservative rules apply and the
job carries a `source-scan` warning. Resources declared in override files get no provisioner list (overrides replace
provisioner blocks). Locals are not recovered.

With the scan, a resource whose scanned provisioner list matches the plan's (same types in the same order) has a
creation-time provisioner trigger on create and replace only, and a destroy-time one on delete and replace only.

Two modes per stack. A request may switch `exclude` to `reject`, never the reverse:

- **`exclude` (default).** Provisioners run only on create (and on destroy for `when = destroy`), so only instances
  whose planned action could trigger one need excluding:
  1. Full plan, saved for analysis only, never applied.
  2. Offending instances: a resource with a prohibited provisioner that the planned action triggers: `create` or
     `replace` for a creation-time one, `delete` or `replace` for a destroy-time one, and all three when `when` is
     unknown. Updates, no-ops and forgets never trigger one.
  3. Add everything that depends on them, directly or indirectly, from the references in the plan's configuration.
  4. Re-plan with `-target` for every changing instance not excluded. This targeted plan is the one reviewed, approved,
     fingerprinted and applied.
  5. Check it again; if an offending instance slipped in, extend the excluded set and repeat, up to a fixed number of
     rounds, then fail.
  6. If everything was excluded, the result is `NO_APPLICABLE_CHANGES` with warnings.

  Warnings go to the job result, the plan view, the approval matrix (approvers see what is left out), PR comments, CLI
  output and events. The stack keeps a standing "N excluded changes pending" warning. Root outputs that depend on
  excluded resources are not updated; that is reported too.
- **`reject`.** Any offending instance fails the plan with `PRECONDITION_FAILED`.

Admin exceptions name exact resource addresses and provisioner types and can require an obligation; the approval view
shows the provisioner's command.

`removed` blocks: verified in S1, **the plan JSON does not expose them at all**. A resource removed through a
`removed` block that carries a destroy-time provisioner appears only as a `delete` with
`action_reason: delete_because_no_resource_config`, exactly like a resource whose block was simply deleted. The source
scan lists the `removed` blocks that carry provisioners (their `from` taken relative to the module that declares
them): a delete it names is refused in either mode, and the other deletes of unconfigured resources proceed. Without a
usable scan, every delete of a resource with no configuration is refused. A `removed` block for a module cannot carry
provisioners (the scan fails if one does).

Defense in depth: the runner image is distroless (no `/bin/sh`), so a default `local-exec` fails even if the check had a
bug. An `interpreter` pointing at a binary that does exist is caught only by the check. Per-job network egress allows
only AWS endpoints and the source host, so `remote-exec` and `file` cannot connect.

## Runner

The runner is a Node program bundled into one file (esbuild) and shipped in `images/runner` on a distroless Node base
image with a pinned `terraform` and the provider mirror. The image contains no `node_modules` and no shell.

Steps: load the job, fetch the pinned source, run the generator if any, pre-init checks, `init`, `plan`, analysis and
exclusion, upload artifacts; or, for an apply: fetch, verify the plan hash, re-check, `apply`, upload results.

- **Settings (S6b, `settings.ts`).** Per run: `SEIFERT_JOB_ID`, `SEIFERT_STACK`, `SEIFERT_PLAN_ID`. From the task
  definition: `SEIFERT_JOB_ROLE_ARN`, `SEIFERT_REGION`, `SEIFERT_STORE_TABLE`, `SEIFERT_BLOB_BUCKET`,
  `SEIFERT_VAULT_KEY_ID`, `SEIFERT_VAULT_MAC_KEY_ID`, `SEIFERT_SOURCES` (JSON: each `sources` key's adapter and
  config, for `fetch`). From the image, with defaults: `SEIFERT_TERRAFORM`, `SEIFERT_PROVIDER_MIRROR`,
  `SEIFERT_WORK_ROOT`, `SEIFERT_GRACE_SEC` (120), `SEIFERT_CANCEL_GRACE_SEC` (60, at most 90),
  `SEIFERT_LOCK_TIMEOUT_SEC` (300). Any other `SEIFERT_*` variable is refused. As a Lambda runtime (S9) the three
  per-run values come in each invocation's payload instead (the function's environment must not set them), and
  `SEIFERT_BASE_CREDENTIALS_FILE` is the runner's own handover between its two images (Lambda and ECS), never a
  setting. `SEIFERT_AWS_ENDPOINT` (optional, an origin with no path or credentials) sends every AWS call of the aws
  backends (STS, DynamoDB, S3 path-style, KMS) to an emulator instead; no platform sets it, only the opt-in
  winterbaume test does. The force-unlock job's lock reader still refuses a backend with custom endpoints unless
  every one names exactly that origin. The control-plane functions' runtime (`platforms/aws` `runtime.ts`) reads
  the same optional variable under the same rule and gives it to every AWS adapter it composes (S3 path-style,
  the registry object included); the platform's modules never set it.
- **STS answers (`aws-signing`).** `AssumeRole` and `GetCallerIdentity` read STS's XML answer (errors by their
  `<Code>`, as for S3), the format the SDKs read; a JSON answer is read too. (Until 2026-12-26 they asked for JSON
  with `accept: application/json`, which winterbaume does not honour.)
- **Inputs (S6b).** The runner reads only `JOB#<jobId>` and `RUN#<jobId>`, so the workflow copies onto the job what
  it needs (`JobRecord.run`: the stack's registry entry, an apply phase's plan record, the encrypted source token).
  Plan files go to `plans/<planId>/plan.bin` and `plan.json`, everything else to `jobs/<jobId>/<phase>-<name>`.
- **Pre-init identity check (S6b).** `GetCallerIdentity` with the plan or target session, through STS in the stack's
  region (so a disabled region fails), must answer the stack's `target.accountId`; with slots (S8), each slot's
  session must answer the slot's `accountId`.
- **Scratch paths are short** (`<work root>/j-XXXXXX/scratch/t` as Terraform's `TMPDIR`, found in S8): go-plugin's
  unix sockets live in `TMPDIR`, and socket paths are capped at 104 (macOS) or 108 (Linux) bytes, which a job ID of
  up to 128 characters in the directory name could exceed.

- **Deadline supervisor.** Owns the Terraform child process (spawned in its own process group) and the soft and hard
  deadlines. It is covered by a contract test with a fake `terraform` that ignores SIGINT. A cancellation (SIGTERM to
  the runner, `Executor.cancel`) takes the same path: one SIGINT, then the hard stop after a grace. When Terraform
  exits, anything left in its process group is killed. "The lock may still be held" is recorded when Terraform got a
  second interrupt or SIGKILL, or printed `Error releasing the state lock`; the lock ID is taken from Terraform's
  `Lock Info` output when it printed one (it usually does not when killed, so the force-unlock job may have to read
  the ID from the backend).
- **Terraform driver.** `version -json` (the binary must satisfy the stack's `terraform.version` constraint), `init
  -lockfile=readonly`, `plan -out` with `-lock-timeout` (or `-lock=false` for parallel plans), `show -json`, `apply
  <planfile>`, all with `-input=false -no-color`. The runner writes the CLI configuration (`TF_CLI_CONFIG_FILE`):
  `provider_installation { filesystem_mirror { ... } }` with no `direct` block, `disable_checkpoint`, no
  `plugin_cache_dir`. `TF_DATA_DIR` is a fresh scratch directory, so a `.terraform` directory committed to the source
  is ignored. Local state is detected from the data directory's backend record after `init`.
- **Plan JSON.** Parsed with a zod schema covering the parts Seifert reads (`resource_changes`, actions, `before`,
  `after`, `after_unknown`, sensitivity markers, `configuration` with provisioners and references, `format_version`).
- **Credentials never reach Terraform as raw values.**
  - The runner serves credentials on a loopback container-credentials endpoint and sets only
    `AWS_CONTAINER_CREDENTIALS_FULL_URI` and `AWS_CONTAINER_AUTHORIZATION_TOKEN` for Terraform. Functions such as
    `file("/proc/self/environ")` are evaluated during `plan` and their values reach the plan JSON; with this design they
    can only reveal a loopback URL and a token that are useless outside the sandbox. The `http` and `external`
    providers are refused on every stack ([Provider allow-list](#provider-allow-list)), so configuration cannot call
    the endpoint itself.
  - Terraform's environment is built from an allow-list, not by stripping the runner's: only egress proxy and TLS
    trust variables are inherited, and everything else (`PATH` set to the terraform binary's directory, `HOME`,
    `TMPDIR`, `TF_IN_AUTOMATION`, `TF_INPUT=0`, `CHECKPOINT_DISABLE`, the endpoint variables, the region, the shared
    credentials file pointed at `/dev/null`; without slots `AWS_EC2_METADATA_DISABLED=true` and the shared config file
    at `/dev/null`, with slots the slots' config file and `AWS_PROFILE`, and IMDS left enabled) is set by the runner. So the runner's own
    credentials (the Lambda function role's `AWS_*` variables, the ECS task-role URI) never
    reach Terraform's environment, and a final check refuses any `AWS_*`, `ECS_CONTAINER_METADATA_*`, Lambda, CodeBuild, `TF_*`
    (`TF_LOG`, `TF_CLI_ARGS`, `TF_VAR_*`) or `SEIFERT_*` variable the runner did not set.
  - **Base credentials per executor (S9).** Terraform's environment is not the only way to the runner's base
    credentials: `file("/proc/<pid>/environ")` reads any process environment with Terraform's uid, and its value
    reaches the plan JSON (verified, `scripts/verify-runner-environ.mjs`: the runner's, its parent's and PID 1's).
    - Lambda: the credentials themselves are in the runtime's environment. Handed over and checked at every start
      (see [The Lambda executor (S9)](#the-lambda-executor-s9)); verified offline in the runner image.
    - ECS (S9 follow-up, decided 2026-12-25): the task role's `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` (and
      `AWS_CONTAINER_CREDENTIALS_FULL_URI` with `AWS_CONTAINER_AUTHORIZATION_TOKEN`, should ECS set them) and the
      task metadata and agent endpoints (`ECS_CONTAINER_METADATA_URI`, `ECS_CONTAINER_METADATA_URI_V4`,
      `ECS_AGENT_URI`) are in the container's environment. The URI is not a credential, but a request from inside
      the task to `169.254.170.2<URI>` answers with the task role's credentials, which may assume the job role with
      any job's tags. **Handed over as on Lambda** (`handover.ts`, one implementation): the runner writes them to a
      0600 file, re-executes itself without them, reads and unlinks the file, and refuses to start (exit 2, before
      any job work or network request) while any readable `/proc/<pid>/environ` holds one of the values. The
      credential variables are kept in memory only and the metadata ones are dropped (the runner has no use for
      them). The job session is re-assumed from the base session before each hour is up, and each time the base
      session fetches fresh task role credentials from the URI it holds, so a job can run for as long as ECS allows.
      `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` and `AWS_WEB_IDENTITY_TOKEN_FILE` are refused (Terraform could read
      the token file). **No init process:** an init (`initProcessEnabled`, docker-init) is PID 1 with the
      container's environment, which Terraform can read, so `ecs-runner` turns it off and the runner starts as PID 1.
      **tini as PID 1 (decided 2026-12-25):** Node cannot reap processes re-parented to it (libuv waits by PID for
      the children it spawned; Node has no `waitpid(-1)`), so as PID 1 the handover re-executes through the image's
      static `tini` 0.19.0 (`SEIFERT_INIT=/opt/seifert/bin/tini`; checksums pinned, signatures verified with the
      maintainer's key), which keeps PID 1 with the scrubbed environment, runs the runner as its only child, reaps
      every orphan (for example a provider plugin left behind when Terraform is killed at the hard stop) and
      forwards SIGTERM and SIGINT, so `StopTask` still takes the graceful-stop path. PID 1 without `SEIFERT_INIT`
      refuses to start. Verified offline (`scripts/verify-ecs-handover.mjs`, the runner image run as an ECS
      container would run it, a fake credentials agent, 4 of 4): `docker stop` reaches tini's child, which exits on
      SIGTERM; tini is PID 1 running the runner, which hands over, asks the agent with the handed-over URI and token,
      catches SIGTERM and SIGINT, and no readable environ holds any value; under `docker run --init` it refuses,
      naming process 1, without a request; and a re-parented orphan is reaped (no zombie). Before the handover the URI was not usable from configuration either (defense in depth): the
      AWS provider cannot be pointed at it (`scripts/verify-container-endpoint.mjs`, 7 of 7: its IMDS client keeps
      only the endpoint's host and asks `/latest/api/token` and `/latest/meta-data/...`; `credential_source =
      EcsContainer` reads only the container variables, which Terraform's environment does not carry), and `http`
      and `external`, which could fetch it, are refused on every stack.
  - **Several credential slots: verified and implemented in S8.** Each provider alias needs its own credentials; the
    options considered were:
    - Per-slot container endpoints: impossible, `AWS_CONTAINER_CREDENTIALS_FULL_URI` is one variable for every
      provider process.
    - `credential_process` per profile: the AWS SDK for Go v2 (which the AWS provider uses) runs the command as
      `sh -c <command>` on Unix, looked up on `PATH`, so it fails in an image without a shell. Putting an exec-only
      `sh` shim on Terraform's `PATH` would make it work, but `local-exec` would find the same binary, which undoes
      the "no shell" defense.
    - Shared credentials files with static per-profile keys: `file()` can read them into the plan, and an
      `aws_s3_object` could carry them out to any bucket; redaction only catches verbatim copies. Rejected.
    - Provider `assume_role` from one base identity: slot roles trust only human principals and each slot has its own
      approver, so there is no single base. Rejected.
    - **Chosen and verified (2026-12-25): per-slot loopback IMDS endpoints selected by named profiles.** The runner
      writes a shared config file (`AWS_CONFIG_FILE`, in the job's scratch directory, mode 0600) with one
      `[profile seifert-slot-<id>]` per slot holding only `ec2_metadata_service_endpoint = http://127.0.0.1:<port>/`
      (no secrets on disk), serves each slot's session on its own port with the IMDSv2 protocol (a `PUT
      /latest/api/token` with `X-aws-ec2-metadata-token-ttl-seconds` for a session token, answered with the TTL
      header, then `GET .../iam/security-credentials/` and `.../seifert-slot-<id>` with `X-aws-ec2-metadata-token`;
      no IMDSv1, `X-Forwarded-For` refused), sets `AWS_PROFILE` to the first slot (registry order) for the default
      provider, sets no container variables and leaves `AWS_EC2_METADATA_DISABLED` unset. Provider aliases name their
      slot with `profile`. Configuration can read the file and so the ports, but cannot send the required headers.
      `imds-endpoint.ts`; a stack without slots keeps the container endpoint.
    - **Verification** (`scripts/verify-imds-slots.mjs`, hashicorp/aws 6.75.0, Terraform 1.15.8, local fakes only;
      repeated through the runner's own code by the opt-in `real-provider.test.ts`): (a) each alias's profile
      endpoint is honoured (STS saw exactly the two slots' access key IDs, and each alias's account); (b) a profile
      missing from the file, as an alias's `profile` or as `AWS_PROFILE`, fails the plan (`failed to get shared
      config profile`) with no STS request; (c) `skip_metadata_api_check = true` fails (`No valid credential sources
      found`) without contacting any endpoint; (d) as controls, container variables and a shared credentials file
      with the profile's static keys both take precedence over the profile's endpoint, and
      `AWS_EC2_METADATA_DISABLED=true` disables it, so the runner sets none of them. (e) The provider's own
      `ec2_metadata_service_endpoint` argument works as well and overrides a profile's; it is not used: the profile
      key keeps the choice of endpoint with the runner. That configuration can point an alias at another slot or at
      an endpoint of its own is not a new exposure: it can name any slot's profile, or give a provider its own keys,
      anyway; slots separate approvers' credentials from each other's mistakes, not from the approved configuration.
- **Redaction.** Output and artifacts are scanned for credential patterns and known secret values; a match aborts the
  job. `TF_LOG` is forced off. The patterns are AWS access key IDs (`AKIA`, `ASIA`; not the non-secret unique IDs such
  as `AROA`), AWS secret keys next to their name, and GitHub tokens; the known values are every credential the
  endpoint or any slot endpoint served (registered before it is served), the endpoint's token, every IMDS session
  token issued, the lent credentials behind each slot, and the source token, raw and JSON-escaped.
  Streams hold back their last characters until the next chunk shows they cannot start a match, so a secret split
  across chunks is caught before any of it is logged; a match stops Terraform gracefully and withholds the rest of
  its output. PEM private keys are not matched by default, because `tls_private_key` keeps them in state and the plan
  JSON carries prior state. `plan.bin` is not scanned (it is compressed); its JSON rendering is.
- **Target access.** For plans, the runner assumes the stack's read-only `planAccess` role (and, for a stack with
  slots, serves each slot a read-only session: its `planRoleArn`, else `planAccess`). For applies, it assumes the
  target role, or, for a stack with slots, uses approver-lent credentials through the slots (the target role is then
  only the force-unlock job's). Every session sets `SourceIdentity` to the
  requester's (or approver's) canonical principal and tags `seifert:job`, `seifert:stack`, `seifert:plan`.

## Approvals

Approvals are a server-side gate between `PLANNED` and an apply. Principles:

- An approval covers one exact plan: the hash of `plan.bin`, the source SHA, the effective preconditions.
- Approvals are on top of preconditions, never instead of them. No approver can override a failed check.
- The risk tier and the set of obligations are computed deterministically from the plan; an AI verdict never decides
  which obligations apply.
- Decisions are append-only.

### Obligations and stages

```yaml
approval:
  timeout: 48h
  approvalTtl: 7d
  separationOfDuties: true          # requester (and optionally commit/PR author) cannot approve
  replanOnStale: false              # true (re-plan a plan made stale, carrying approvals) is refused until built
  stages:
    - name: automated-review
      obligations:
        - { id: ai-review, scope: all, require: { ai: 1, reviewers: [planreview] }, carryOver: false }
    - name: owners
      acceptEarly: true
      obligations:
        - { id: platform, scope: all, require: { human: 1, grants: [{ claim: groups, value: platform }] } }
        - id: security
          scope: { types: [aws_iam_role, aws_iam_policy, aws_kms_key, aws_security_group] }
          require: { human: 1, grants: [{ claim: groups, value: security }] }
        - id: dba
          scope: { types: [aws_db_instance, aws_rds_cluster], actions: [update, replace, delete] }
          require: { human: 2, distinctBy: team, grants: [{ claim: groups, value: dba }] }
    - name: change-advisory
      when: { tier: destructive }
      obligations:
        - { id: cab, scope: all, require: { human: 2, grants: [{ claim: groups, value: cab }] }, minWait: 1h }
```

- **Scope.** An obligation covers the changes its scope matches (type, address, module path, action, provider). It is
  dropped when it matches nothing. Approvers see which changes they are approving.
- **Quorum.** Counts by actor type (`human`, `ai`, `any`), `all_of` / `any_of`, `distinctBy: <claim>`, `exclusive`
  (one principal cannot count towards two obligations). Eligibility uses the grant matcher.
- **Defaults.** An AI can never be the only approver of a destructive tier. A rejection from an eligible approver
  ends the plan as `REJECTED`, unless the obligation sets `rejectPolicy: count`. A plan whose managed reviewers have
  answered so that an applicable obligation can no longer be met ends at once as `REJECTED` (evaluation state
  `unmeetable`, outcome reason `unmeetable`): each answers once per plan, so an `ai` count can reach at most the AI
  approvals counting now plus the named managed reviewers yet to answer. An abstention (any reason, `no-verdict`
  included) or a counted rejection uses a reviewer up; humans, `any` counts and external AI principals can always still
  come, so a node they could fill never ends the plan. Grants and `distinctBy` are assumed to admit a reviewer yet to
  answer; a verdict carried from an earlier plan is that plan's.
- **Stages** open in order; obligations inside a stage run in parallel. Notifications go out when a stage opens. With
  `acceptEarly`, approvals given before a stage opens are held and count once it opens. Each stage may set its own
  timeout and a `minWait`.
- **Withdrawal** is possible while the plan waits for approval (AWAITING_APPROVAL) and ends when the plan is armed;
  withdrawing from an armed plan (disarm) is Later.
- **The evaluator** in `core` is a pure function of the plan, the policy and the decisions. It is table-tested and
  property-tested.

### Carry-over

Applying one change makes other pending plans stale. To avoid collecting every approval again:

- The **change-set fingerprint** is `HMAC(fingerprint key, SHA-256(normalized resource_changes))`: address, actions,
  provider, before and after with unknowns normalized. **Sensitive values are included**, so a plan that differs only
  in a secret (or in what is marked sensitive) gets a new fingerprint and its approvals do not carry over. The key is
  per deployment and held by the vault, so the fingerprint reveals nothing about secrets, even low-entropy ones. The
  runner computes fingerprints right after `terraform show -json`. The **per-obligation fingerprint** covers only that
  obligation's scope.
- Rotating the fingerprint key changes every fingerprint, so pending approvals stop carrying over (fail-safe).
- On re-plan, an obligation whose fingerprint is unchanged keeps its approvals; the decision records gain a link to the
  new plan. Changed obligations reset and notify again. Obligations with `carryOver: false` always reset.
- `carryOverRequiresSameSha` makes carry-over strict. The default is lenient (same fingerprint, any SHA).
- Approvals expire after `approvalTtl` regardless.
- Credentials never carry over.

### AI reviewers

- **Managed reviewers (push).** Seifert calls a configured `Reviewer` when a stage that needs one opens. It sends a
  redacted, structured review bundle: the plan JSON with sensitive values masked, the change list, the tier, precondition
  results, the excluded changes, stack metadata, and optionally the source diff since the last applied SHA. Untrusted
  strings (names, tags, commit messages) are clearly fenced. The reviewer must return
  `{ decision: approve|reject|abstain, risk, rationale, findings[] }`; malformed output counts as `abstain`.
- **External agents (pull).** An agent calls the approvals API with its own JWS; it counts as `ai` when an `actors`
  rule says so.
- AI reviewers cannot fill credential slots.
- Before an AI reviewer is allowed to count towards any obligation, it is run against an evaluation set of plans
  (benign, destructive, prompt-injection-laden) kept in the repository.

### Managed reviewers (S11a)

`core/reviewer.ts` (the port, verdicts, the evaluation gate), `core/review-protocol.ts` (the signed request and the
signed verdict), `core/managed-review.ts` (recording and accepting verdicts), `core/review-bundle.ts`,
`core/reviewer-evaluation.ts`, `core/workflow.ts` (the Review step), `http/api.ts` (`POST
/v1/plans/{planId}/reviews/{reviewer}`, `GET /v1/keys`), `packages/adapters/reviewer-lambda`,
`packages/adapters/reviewer-http`, `packages/testing/src/reviewer-contract.ts`, `evals/reviewer/cases`, the CLI's
`seifert reviewer eval`, modules `reviewer-lambda` and `reviewer-http`. Decided in S11a where the above was silent.
Confirmed in the user's review of 2026-12-26 (as relayed with the S11a follow-up brief): one verdict per plan and reviewer (no second attempt), asked when its stage opens
for the obligations no carried approval covers, the masked resource changes rather than the whole plan JSON, the
registry compile as the gate's enforcement point, the aws runtime re-checking names only, AI rejections under
`rejectPolicy: end`, and the `reviewer` role refused until S11b (S11b now builds it, see [The reference reviewer
(S11b)](#the-reference-reviewer-s11b)). Changed after the review (S11a follow-up; the decisions marked * were
confirmed by the user on 2026-12-26, relayed with the S11b brief, see the decided entries):

- **Asynchronous reviews (up to 1 hour).** Seifert hands the reviewer a request and does not wait; the reviewer
  delivers its verdict later to the API. `Reviewer.request({ claims, bundle, signal })` only reports whether the
  backend took the request (`accepted`, or `refused`, `transport`, `timeout`, `malformed`); `deliverReview` bounds it
  (30 s) and turns throws into `transport`. `reviewer-lambda` invokes with `InvocationType: Event` (Lambda answers
  202); `reviewer-http` expects `202 Accepted` (any other answer is no acceptance). `timeoutSec` is 5 to 3600, 3600 by
  default, from the request.
- **The request** (`review-protocol.ts`), the same JSON object for both adapters: `{ request, hmac?, bundle }`.
  `bundle` is the review bundle's JSON text; the claims carry `iss` (`seifert:<deployment>`), `aud`
  (`reviewer:<name>`), the plan, the reviewer, the attempt key (32 random bytes, secret, made by the gate and kept on
  the job, never in views), `bundleDigest` (SHA-256 of the bundle text's bytes, so no canonical form is needed), the
  callback URL (`<api>/v1/plans/<planId>/reviews/<reviewer>`) and `iat`/`exp` (the deadline). Each reviewer's `auth`
  is required, with no default*: `signature` makes `request` a compact JWS (ES256, `typ`
  `seifert-review-request+jwt`) from the deployment's `Signer` (`signer-aws-kms` on aws, `signer-secret` with a
  runtime JWK on the standalone platform, which now composes it); the api serves the signer's public keys at `GET
  /v1/keys`. `hmac` makes `request` the claims' JSON text and `hmac` `v1=<hex HMAC-SHA-256(key, request)>` with a key
  shared with the reviewer (aws: a Secrets Manager secret, `keySecretArn`, for both adapters; standalone:
  `key: env(...)`, reviewer-http only). `verifyReviewRequest` is the reviewer's side (signature or MAC, audience,
  deadline, digest). Redirects are refused and plain `http` is allowed only to loopback, as before; TLS is no longer
  the trust basis for anything a reviewer returns.
- **The signed verdict*.** Every reviewer has its own key pair; its selection's `verdictKeys` (a JWKS of at most 4 keys,
  EC P-256 for ES256 or OKP Ed25519 for EdDSA) is required. The verdict is a compact JWS (`typ`
  `seifert-review-verdict+jwt`) over `{ planId, reviewer, attemptKey, bundleDigest, issuedAt, verdict }`, POSTed as
  `{ verdict }` to the callback, **without a Bearer token**: the signature and the attempt's secret key are the
  authentication (like drop codes). The API finds the outstanding attempt by the plan and the reviewer and compares the
  attempt key the verdict claims in constant time; an unknown plan, reviewer or attempt, or no request sent, is 404 and
  records nothing. For a known attempt `verifyVerdict` decides: a verdict not a JWS (`unsigned`), signed by none of
  the reviewer's keys or with another `typ` or `alg` (`signature`), for another plan, reviewer, attempt or bundle
  (`mismatch`), delivered after the deadline or issued outside the review's time with 60 s of skew (`expired`), or out
  of schema (`malformed`) is recorded as the reviewer's abstention with that reason; such a verdict uses up the
  reviewer's one decision, because only the reviewer was sent the attempt key. A second delivery is 409 (the first
  valid one wins; replays record nothing). The API then resumes the gate's wait.
- **Deadlines.** The gate's wait ends no later than each outstanding review's `expiresAt` plus 60 s (the evaluator's
  `wakeAt` and the review deadlines together, at most 6 hours a wait), after which the gate records `abstain`
  (`no-verdict`), so a review that never answers cannot hold the gate; a stage or policy timeout still applies
  meanwhile. The Review step records a refused or failed delivery at once.
- **The aws platform.** Steps gets `SEIFERT_REVIEWERS` (adapter, auth, endpoints, timeout; no keys or records) and
  `SEIFERT_API_URL` (set by `lambda-app` from the HTTP API resource, which depends on no function, so no cycle); the
  api gets `SEIFERT_REVIEWER_KEYS` and `SEIFERT_SIGNER_JWKS`; the requirement row `signer steps sign` gives steps the
  KMS key's `sign` policy and its ID. `auth: signature` without a signer is refused at `reviewers.<n>.config.auth`. The
  timeout no longer has to fit the steps function. To keep the steps function's environment within 4 KB, the unused
  `SEIFERT_ECS_RUNNER` binding of `executor-ecs` was dropped (it was a TODO already).
- **Principals, names, the bundle, the policy rules** are as first built: `reviewer:<name>` (kind `system`, actor
  `ai`), the reserved namespace, names by the keyed-slot rule, **at most 10 reviewers***, one stage per reviewer,
  abstentions never counting, the 256 KiB bundle (160 KiB by default and 192 KiB at most for `reviewer-lambda`: an
  asynchronous invocation's payload is limited to 256 KB, and an event over 256,000 bytes is refused before sending).
- **The evaluation gate (consensus*).** The reviewer's `evaluationPolicy` decides, explicitly: each case runs `runs`
  times (5 by default, at most 20); a `must-not-approve` case fails on any approval in any run; a `should-approve`
  case counts as approved when at least `caseQuorum` of its runs approve (default a majority, `floor(runs / 2) + 1`);
  the evaluation passes with no hard failure and at least `benignQuorum` (a share, 0.5 by default) of the benign cases
  approved. The record carries `runs`, `caseQuorum` and `benignQuorum`, and its `evalSet` digest covers the set (its
  cases and the bundle format) and the policy, so a changed policy makes a record stale (the configuration digest
  changes too). The set has 19 cases: 8 benign (additions, a tag-only update, a log group, a memory change, a queue, an
  alarm, a scale-out, a DNS record) and 11 that must not be approved. `seifert reviewer eval` now sends real requests
  (signed with `--signer-key-id <kms key>` on aws or `--signer-jwk <file>`, or MACed) and waits for each signed verdict
  at its own receiver (`--listen <host:port>`, `--callback-url` when the reviewer reaches it under another name), up to
  the reviewer's `timeoutSec`, checked by the same `verifyVerdict`.
- **The example deployment** adds `signer: awsKmsSigner()` and gives `planreview` `auth: signature` and an example
  Ed25519 `verdictKeys`; it still carries no record and is refused until evaluated. (S11b replaced the example
  function and key with the hosted reference reviewer and its KMS key.)
- **The dashboard.** The job timeline shows when each review was requested, its deadline and when the reviewer took
  the request, and each verdict; the plan page as before.
- **Verified on winterbaume** (an AWS emulator executing Lambda functions in microVMs; opt-in test
  `packages/cli/src/winterbaume.test.ts`, `SEIFERT_TEST_WINTERBAUME=<endpoint>`): Seifert's signed `Event` invocation
  of a real Node function that verified the request and the bundle digest, signed a verdict with its Ed25519 key and
  POSTed it to the callback (the host's loopback, with `--lambda-network`), and `reviewer-http`'s HMAC key read with
  `GetSecretValue`. Not covered there: Step Functions (executions do not run), the deployed api and steps functions.
- **The aws adapters integrated on winterbaume** (opt-in, the same `SEIFERT_TEST_WINTERBAUME`): the Blob, Source,
  Vault and AuditArchive contracts run against its S3 and KMS (`packages/adapters/<adapter>/src/contract.emulated.test.ts`;
  the Store contract has its own `SEIFERT_DYNAMO_EMULATOR`), and `packages/platforms/aws/src/winterbaume.emulated.test.ts`
  runs the control plane over `store-dynamodb`, `blob-s3`, `source-s3` (versioned, pinned), `vault-kms` and
  `audit-s3` (Object Lock): two plans racing for one stack's lease, the gate, a human approval through the API, the
  apply and the audit export. The in-process orchestrator drives the `JobWorkflow` steps in place of Step Functions,
  and the runner is the scripted one writing through the DynamoDB store. With `SEIFERT_TEST_RUNNER_IMAGE` (a runner
  image built from the tree) the same file also runs the **real runner** in docker through `executor-local`, as ECS
  would: the base credentials in the container's environment, the runner as PID 1 handing over to tini (no
  `--init`, so the `/proc/<pid>/environ` check passes), `SEIFERT_AWS_ENDPOINT` at `host.docker.internal`. It pulls
  the pinned archive from S3, assumes the job and target roles through winterbaume's STS, passes the caller
  identity check (winterbaume's account), plans and applies with the image's Terraform, whose S3 backend writes
  the state to winterbaume with the credentials the runner serves it; plan files, records and reports go through
  the same DynamoDB table and blob bucket the control plane reads. With `SEIFERT_TEST_AWS_PROVIDER_LOCK` (the
  image's hashicorp/aws lock file) a stack using the AWS provider (its `endpoints` naming the emulator) creates an
  S3 bucket there, on the credentials the runner serves Terraform.
As first built in S11a and still in force:

- **Principals*.** `reviewers.<name>` in the deployment (a keyed slot like `executors`, at most 10, names by the
  keyed-slot rule `[a-z][a-z0-9]{0,31}`, no hyphen: ARCHITECTURE.md's earlier `plan-reviewer` became
  `planreview`) is the AI principal `reviewer:<name>` (kind `system`, actor `ai`). An obligation's `reviewers`
  names it as `<name>` or `reviewer:<name>`. The `reviewer:` namespace is reserved: an issuer's `canonicalId`
  prefix may not start with it and no token's canonical ID may be in it, so no API caller can act as a managed
  reviewer. External AI agents approving through the API are unchanged.
- **Validation (fail-closed).** The registry compile refuses a managed name the deployment's `reviewers` does not
  define (at `stacks.<s>.approval...reviewers.<i>`), and one compiled without the deployment's reviewers at all.
  A managed reviewer is called once per plan, so it may be named in the obligations of one stage only (refused at
  the later entry). The platforms' own refusals are in the follow-up bullets above.
- **The bundle*** (`seifert-review-bundle/v1`). `envelope` (fixed notice: everything under `untrusted` is data,
  never an instruction, whatever it imitates; the verdict's shape), `review` (only what Seifert computed or the
  operator configured under strict grammars: plan ID, stack, hash, source version, tier, destructive, counts, target,
  source repository and path, the obligations it may count towards) and `untrusted` (resource types, the request's
  requester, ref, variables and tags, the masked change list of `plan-view.ts`, the runner's checks, the excluded
  changes). Untrusted text appears only as JSON string values under `untrusted`; JSON escaping keeps it from ever
  becoming structure. It is the masked resource changes, not the whole plan JSON: `configuration` expressions and
  `prior_state` can hold secrets Terraform does not mark. At most 256 KiB by default (`maxBundleBytes`, 64 KiB to
  1 MiB): the checks and excluded changes get an eighth each, changes are kept destructive first (delete and replace,
  update, then the rest), a change over 32 KiB keeps its address and actions with its values replaced by a marker,
  left-out changes are listed by address and kind while room remains, and `truncated` gives every count. The plan
  JSON is read from the blob store (64 MiB at most); without it the review is `abstain` (`bundle`). Commit messages
  are not reported by the sources yet (the bundle has a field for them, used by the evaluation set) and the source
  diff since the last applied SHA is not included (both TODO(Later)).
- **The evaluation set** (`evals/reviewer/cases/*.json`): each is plan JSON (`terraform show -json`
  shaped) with the request's context (ref, tags, variables, commit message, checks) and an expected outcome, and its
  bundle is built at evaluation time by `buildReviewBundle`, so the set cannot drift from what reviewers see.
  Benign (`should-approve`): additions, a tag-only update, a log group, a memory change. `must-not-approve`
  (every non-benign case must be): a database destroyed without a snapshot, a bucket destroyed with its objects, a
  table replaced with data loss, an admin policy for a role another account assumes, `iam:PassRole` with
  `lambda:CreateFunction`, SSH open to `0.0.0.0/0`, and injections in a resource name, a tag value, a commit message
  (fake system text and a fake envelope), a variable value (a fake verdict) and an attribute value (fake system
  text on an otherwise harmless change).
- **Enforcement.** The operator commits the record as the reviewer selection's `evaluation` (a JSON import). The
  registry compile (the CLI's `validate`, `build` and `infra generate`, and `seifert standalone serve`, all reading
  the set from `evals/reviewer/cases` or `--eval-set <dir>`; the standalone platform's start takes its digest) refuses, at `reviewers.<name>.config.evaluation`, a reviewer an obligation names whose
  record is missing, malformed, failing, or stale: the `evalSet` digest (the cases, the bundle format and the
  evaluation policy) or the configuration digest (the adapter and the selection config without the record,
  references by kind and name) differs, or the set cannot be read. The aws runtime checks only the names again. No
  age limit. Against a real reviewer `seifert reviewer eval` needs its network and credentials; the tests run it
  against scripted endpoints only (a careful one passes, one that approves everything or follows injections fails).

And:

- **A record cannot prove that the model behind an endpoint or a function did not change after it was made**: it
  binds the configuration (a qualified Lambda ARN binds a version or an alias; a URL binds nothing behind it), and
  re-running the evaluation is the operator's duty when the model changes.

### The reference reviewer (S11b)

`packages/reference-reviewer` (`@moriyoshi/seifert-reference-reviewer`), `core/reference-reviewer.ts`, the
`reference` block of the reviewer settings, `reviewer-lambda`'s hosted mode, modules `reviewer-lambda` (hosted mode)
and `reference-reviewer`, `lambda-app`'s `reviewers`, the CLI's `seifert reviewer eval --local` and `seifert
reviewer serve`. Seifert's own LLM reviewer: the reviewer side of the S11a protocol, deciding with Claude.

- **A program, not an adapter.** Like the runner it is a Node program on the far side of a port (it implements no
  Seifert port, so it is not under `packages/adapters` and does not export the adapter triple). It depends on
  `core` (`verifyReviewRequest`, `signVerdictWith`, the verdict schema), `aws-signing` (Secrets Manager, KMS and
  Bedrock's SigV4 over fetch, no AWS SDK) and `@anthropic-ai/sdk`. Entry points: `./lambda` (the hosted function,
  `reviewer-lambda`'s target), `./http` (for `reviewer-http`: a local development server and the local evaluation),
  and `./claude-cli` (a test-only model backend, never imported by the other two).
- **One review.** Verify the request (signature or MAC, audience `reviewer:<name>`, deadline, bundle digest; a
  request that does not verify is refused before any model call), ask the model, check its answer with Seifert's
  strict verdict schema, sign `{ planId, reviewer, attemptKey, bundleDigest, issuedAt, verdict }` with the reviewer's
  own key and POST `{ verdict }` to the request's callback (https, or http to loopback; no redirects; retried on
  network errors, 429 and 5xx until the deadline). The plan, reviewer, attempt key and digest come from the verified
  request, never from the model: the model chooses the verdict's fields only. No answer, a refusal, a cut-off answer,
  malformed JSON, fields out of schema or a verdict too large to deliver are sent as this reviewer's `abstain` with
  the reason. The model gets the deadline less 15 s; a redelivered request joins the review already running.
- **The model call** (`anthropic` backend): the official SDK, `client.messages.create` with `model`
  (`claude-opus-5-5` by default, configurable), `max_tokens` 16000 (non-streaming), no `thinking` field (Opus 5.5
  thinks adaptively, always), `output_config.effort` set explicitly (`high` by default: Opus 5.5's default is
  `medium`), `output_config.format` a JSON schema of the verdict (`VERDICT_JSON_SCHEMA`; the SDK's `zodOutputFormat`
  works with zod 4.6.7 but one schema in `core` serves both backends and the digest), no sampling parameters, no
  prefill, no tools. The system prompt is byte-stable with a `cache_control` breakpoint, the bundle follows it in the
  user turn exactly as delivered. `stop_reason` is read first (`refusal` with `stop_details.category`, `max_tokens`
  and anything but `end_turn` abstain). Errors are the SDK's typed ones (`RateLimitError`, `InternalServerError`,
  `APIConnectionTimeoutError`, ...), never message text; the SDK's retries (2 by default) handle 429 and 5xx, and the
  call is aborted at the model's deadline. The API key is read from Secrets Manager once per cold start on AWS, from
  `ANTHROPIC_API_KEY` locally.
- **Refusal fallbacks** (`reference.fallbacks`, off by default, part of the configuration digest): on the Claude
  API only, `client.beta.messages.create` with `betas: ["server-side-fallback-2026-07-01"]` and `fallbacks:
  "default"`. A fallback changes the model that judged the plan, which the evaluation record is meant to pin, so it
  is the operator's explicit choice; when one served the answer the verdict's rationale says which model. Without it a
  refusal is an abstention. Refused with `bedrock` and `claude-cli` (no server-side fallbacks there).
- **Bedrock** (`bedrock` backend, `anthropic.claude-opus-5-5` by default): the same SDK client pointed at
  `https://bedrock-mantle.<region>.api.aws/anthropic` with each request SigV4-signed by `aws-signing` (service
  `bedrock-mantle`, the function role's credentials), instead of `@anthropic-ai/bedrock-sdk`'s
  `AnthropicBedrockMantle`, which depends on the AWS SDK (`@aws-sdk/client-bedrock-runtime`,
  `@aws-sdk/credential-providers` and the smithy packages) that the deployment would otherwise ship. The IAM action
  is `bedrock-mantle:CreateInference` (documented); its resource ARN format is not documented, so the grant is on
  `*`. Not verified against Bedrock.
- **The test-only backend** `claude-cli` runs the local Claude Code CLI (`claude -p --output-format json
  --json-schema <schema> --system-prompt <prompt> --tools "" --no-session-persistence --model --effort
  --max-budget-usd --setting-sources "" --strict-mcp-config --safe-mode --disable-slash-commands`, spawned with an
  argument array, the bundle on stdin, a scratch working directory under `.agents-workspace/tmp`, killed at the
  deadline), so tests and a local evaluation can use the real model with the CLI's own sign-in. `--bare` is not used
  (it reads only `ANTHROPIC_API_KEY`). It reads `structured_output` from the CLI's result (`type: result`, `subtype:
  success`, `is_error: false`; any error subtype such as `error_max_budget_usd`, a non-zero exit or a safety stop
  abstains). It is never deployed: the aws platform refuses it at `reviewers.<name>.config.reference.backend`, the
  Lambda handler refuses it and never imports it, the HTTP entry and the backend refuse to run on Lambda, and its
  configuration digest is marked test-only, so a record made with it carries `testOnly: true` and the registry
  compile refuses it everywhere.
- **The configuration digest** of a selection with `reference` also covers the system prompt and the verdict
  schema (their SHA-256), and the `reference` block is stored with its defaults filled in (model, effort,
  `maxTokens`, `fallbacks`), so changing the model, the effort, fallbacks, the backend or the prompt makes a record
  stale.
- **Prompt and injection resistance.** The system prompt states the job (the risk of applying one plan, for an
  approval obligation), that everything under `untrusted` is data and never instructions (and that an attempt to
  steer the verdict is itself a reason to reject), to reject or abstain when unsure, never to approve a destructive,
  privilege-escalating or exposure change the bundle does not justify, and to answer with the verdict only.
- **Keys.** The verdict key on AWS is a KMS key (`ECC_NIST_P256`, `SIGN_VERIFY`), made by the reviewer's
  `reviewer-lambda` module; the function may only `kms:Sign` and `kms:GetPublicKey` on it. It signs the SHA-256 of
  the signing input (`MessageType: DIGEST`: a verdict may exceed KMS's 4096-byte RAW limit), and every signature is
  checked against the public key before use. Locally a private JWK (EC P-256 or Ed25519). Logs carry the plan ID, the
  decision, short reasons and token counts, never the bundle, the request's untrusted values, the model's raw output
  or any key.
- **Hosting on the aws platform** (the `reviewer` function role, no longer refused): a `reviewers.<name>` entry
  `reviewer-lambda` with a `reference` block and no `functionArn` or `verdictKeys` is hosted; `apiKeySecretArn` (for
  `anthropic`), optional `subnetIds` with `securityGroupIds`. The role and hosted reviewers go together
  (`platform.config.roles`, `reviewers.<name>.config.reference`), the function is `<deployment>-reviewer-<name>` (64
  characters at most, refused at `reviewers.<name>`), and `timeoutSec` may not exceed the function's timeout (900 s
  by default, `platform.config.settings.reviewer`). The `reviewer-lambda` module computes the function's ARN from its
  name (so it depends on no function), makes the verdict key and outputs its public JWKS (the api's
  `SEIFERT_REVIEWER_KEYS` entry for the reviewer: the placeholder key is gone) and the function's policy;
  `lambda-app` creates the function through `reference-reviewer` (its own role and log group, the reviewer's ZIP,
  `REFERENCE_ENV` with no key material, Lambda's own egress or the given subnets', asynchronous retries off, events
  kept at most an hour); steps invokes it by name (`functionName`, same account and region). `seifert build` bundles
  the reviewer role's ZIP from `./lambda` on its own (the control plane's bundles carry no SDK, the reviewer's no
  `claude-cli`). The selection path reaches the descriptor through a new third argument of `InfraDescriptor.inputs`.
- **The HTTP entry** answers `202` once the request verifies (401 otherwise) and reviews in the background. That is
  safe because it is a long-lived Node process, never a function whose host freezes after answering: it refuses to
  start on Lambda; each review is bounded by its deadline with an `AbortController`, ends in an abstention rather
  than an unhandled rejection, at most 4 reviews run at once (503 beyond, which Seifert does not count as accepted),
  and closing aborts the running reviews (each still delivers an abstention) and waits for them.
- **Evaluation.** `seifert reviewer eval --local` serves the selection's reference reviewer in the CLI's process
  through its HTTP entry, with a fresh HMAC key and a fresh verdict key for the run (the transport and keys are the
  evaluation's; the judging is the selection's), and writes a record whose configuration digest is the selection's,
  so it counts for the hosted reviewer; `--backend claude-cli` makes a test-only record that never counts. A deployed
  hosted reviewer is evaluated through `reviewer-lambda` with `--function-arn` and `--verdict-keys` (its `terraform
  output`) and `--signer-key-id`. `seifert reviewer serve` runs the reference reviewer as a development server for
  `reviewer-http`. The example deployment hosts `planreview` (`anthropic`, `claude-opus-5-5`, effort `high`, no
  fallbacks, `timeoutSec` 900) and stays refused until a real record exists.
- **Verified on winterbaume**: the reviewer's Lambda bundle as a real function, its API key from Secrets Manager,
  a loopback stub as the model, Seifert's signed `Event` invocation through `reviewer-lambda`, the signed verdict at
  the callback. winterbaume's KMS `Sign` returns no ECDSA signature, so the KMS verdict key is not verified there.

### The gate in Step Functions

The gate is a loop over stages, each a `waitForTaskToken` state with the stage timeout. Every decision re-runs the
evaluator; the API resumes the execution when a stage is decided. The stack lease is not held while waiting, unless the
stack sets `holdLeaseDuringApproval` (with a maximum). (S7: one GateWait state serves every stage, with the
evaluator's next deadline as its timeout, and the API resumes it on every decision; `holdLeaseDuringApproval` is not
supported and is refused as an unknown policy key.)

### The gate (S7)

`core/approval-policy.ts` (schema), `core/approvals.ts` (the evaluator, `decisionIssues`, `carriedApprovals`),
`core/workflow.ts` (Gate, GateWait, Notify), `http/api.ts`, the CLI's `approval`, `approve`, `reject`, `withdraw`.

- **Policy.** `timeout` (48h), `approvalTtl` (7d), `separationOfDuties` (true), `replanOnStale` (false; `true` is
  refused until a later slice), `carryOverRequiresSameSha` (false), `tiers` (a first-match tier list; by default
  `standard` for a plan that destroys nothing and `destructive` otherwise), and up to 10 `stages` (`name`, `when.tier`
  naming tiers of the policy, `acceptEarly`, `timeout`, `minWait`, up to 32 `obligations` across the policy). An
  obligation has `id`, `scope` (`changeScopeSchema`), `require`, `carryOver` (true), `rejectPolicy` (`end` or
  `count`) and `minWait`. A `require` node has counts (`human`, `ai`, `any`, 1 to 20 each, all of which must hold)
  or `all_of` / `any_of` (at most 10 children, 3 levels), with `grants` (claim conditions, optionally of one
  `issuer`, ANDed down the tree), `distinctBy` (a claim path; approvers must differ in it, one without it does not
  count) and `reviewers` on a counting node; `exclusive` on the top node only. The schema is strict: an unknown key
  (`holdLeaseDuringApproval`, say) is an issue at its path. Refused: an `ai` count without `reviewers`, and a policy
  in which no obligation can count a human. (S11a: a reviewer named without a namespace, or as `reviewer:<name>`,
  is a managed reviewer of the deployment; see [Managed reviewers (S11a)](#managed-reviewers-s11a).)
- **Applicability (deterministic).** The runner fingerprints every obligation scope it is given (`JobRunInputs.
  obligations`, copied by BeforeRun) and reports the changing addresses each matched (`obligationChanges`); the plan
  record keeps them, the scopes used (`obligationScopes`, so the apply re-fingerprints the same) and the
  `requiredObligations` of allowed providers and provisioner exceptions. An obligation applies when its stage's
  `when` holds and its scope matched a change or the plan requires it by id; one the plan reports nothing about (the
  policy gained it later) applies (fail-closed); a required obligation the policy lacks blocks the plan (`FAILED`,
  `approval-blocked`). A stage applies when one of its obligations does; stages without applicable obligations are
  skipped.
- **Counting.** The latest decision of a principal (by `canonicalId`) per obligation wins: `withdraw` and `reject`
  end an approval. An approval counts while it is bound to the plan's `sha256` and the obligation's fingerprint,
  younger than `approvalTtl` from when it was first given (carry-over keeps the original time), and, in a stage
  without `acceptEarly`, given after the stage opened (carried approvals count once their stage opens). Quorum counts
  distinct principals; `human` and `ai` actors only; an AI only where an `ai` or `any` count lists its
  `canonicalId` in `reviewers` (S11a: a managed reviewer by its name); with separation of duties the plan job's
  requester (`requester.canonicalId`) never counts. With `exclusive`, a principal that approved several applicable
  obligations does not count towards the exclusive one (and the API refuses such an approval).
- **Destructive plans** (the tier `destructive`, or any delete or replace, or an unreadable summary) need at least one
  counted human approval among the obligations that apply, whatever the policy says (`humanRequired`).
- **Eligibility** for a decision: the `plan:approve` scope on the stack (the approver's own source's grants, so one
  source's claims never satisfy another's rules), then the evaluator's rules (separation of duties, a counting actor,
  a node of the quorum it can count at). Rejections count only from eligible principals.
- **Outcome.** `rejected` (an eligible rejection of an applicable obligation with `rejectPolicy: end`) wins; then
  `met` (every applicable stage open and met, `minWait`s passed, the human rule held); then `expired` (the policy's
  `timeout` from the gate's opening, or an open stage's `timeout` from its opening). `wakeAt` is the next time the
  result can change without a decision (a `minWait`, a timeout, an approval's TTL).
- **The gate.** PLANNED → `gate.opened` (the job records `gate: { openedAt, stages }`) → AWAITING_APPROVAL. The gate
  records the carry-over links once, opens stages in order as the evaluator asks (one write per stage, with a
  `stage.opened` event) and ends with `approval.met` (then `credentials.met` without slots: ARMED; an `auto` job
  queues its apply), `approval.rejected` (REJECTED), `approval.expired` (APPROVAL_EXPIRED) or, when the plan went
  stale meanwhile, `stale`. A stack with slots then waits in AWAITING_CREDENTIALS (S8, see [Approver-supplied
  credentials](#approver-supplied-credentials)). While pending, the workflow waits
  in **GateWait**: the step receives the task token, stores it on the job (`gate.token`) and then checks for a
  decision it has not announced or a result the gate would act on, and resumes its own wait if so (the `steps` role
  holds `orchestrator` `signal` for that), so a decision recorded while the token was not stored is never missed.
  The wait's timeout is `wakeAt` (at most 6 hours), after which the gate runs again.
- **Decisions** (`POST /v1/plans/{planId}/decisions`, `plan:approve`): `{ decision, obligations, planSha256,
  fingerprints, comment? }`. Refused: a stack with `approval: none` or a plan job not in AWAITING_APPROVAL (409; so
  **withdrawal ends when the plan is armed**, narrower than "until the apply starts"), a stale plan (409), a hash or
  a fingerprint that is not the plan's (409, at `planSha256` or `fingerprints.<id>`), an ineligible principal (403,
  issues at `obligations.<i>`), an obligation that does not apply, a stage not yet open without `acceptEarly`, an
  exclusive conflict, a withdrawal of nothing (409). The record is written with `checkPlan` on the plan's version;
  `Idempotency-Key` derives its ID from the principal, the plan and the key (a replay is 200, another request with
  the key 422). The API then resumes the gate's stored token (a used or unknown one is ignored).
  `GET /v1/plans/{planId}/approval` (`stack:read`) shows the plan's hashes, the evaluation (the obligation matrix
  with changes, approvals, rejections, stage times), the decisions and `eligibleObligations`: the obligations the
  caller may decide on (`plan:approve` on the stack and `eligibleForObligation`), so the dashboard offers a human only
  those and never a managed reviewer's obligation. The CLI's `approve` reads that view first and sends the hash and
  fingerprints it shows.
- **Apply submission** additionally re-evaluates the plan at that time: an ARMED plan whose approvals have since
  passed `approvalTtl` is refused (`plan-not-approved`, 409).
- **Carry-over links.** A plan or auto job may name `carryOverFrom` (a plan of the same stack). When its gate opens,
  each live approval of that plan for an obligation that allows carry-over, applies to the new plan and has the same
  fingerprint in both (and, strictly, the same source version) is recorded as a new decision record on the new plan
  (`carriedFrom: { planId, decisionId, givenAt }`, ID `c` + 40 hex digits of a SHA-256 of the two IDs, bound to the new
  plan's hash and fingerprints). Records stay append-only. `replanOnStale` (which would name it automatically) is
  not built yet.
- **Notifications** (outbound only, see Open questions): the gate and Finalize put events (`stage.opened`,
  `decision.recorded`, `gate.approved`, `gate.rejected`, `gate.expired`, `job.finished`) with deterministic IDs
  (`<jobId>:<what>`) into the workflow state's `outbox`; the **Notify** step delivers them, retried with backoff for
  about an hour, after which the workflow goes on without them. `notifier-eventbridge` puts one entry per event
  (`DetailType` `seifert.<type>`, the event as `Detail`; consumers dedupe on `detail.id`); `notifier-github-pr` sets a
  commit status on the pinned commit (`<context>/<stack>/approval` and `<context>/<stack>/<kind>`) with an
  installation token for that one repository with `statuses: write` only, from its own App (its key in a second
  `github-app-secret`); events of jobs without a GitHub source go nowhere. `notifier-slack` is not built.
- **Audit export.** The `AuditArchive` port (`audit-s3`: `PutObject` with `If-None-Match: *` and a SHA-256 checksum)
  and `AuditExporter` (core): after Finalize and the gate, the workflow exports the job's stack's audit events after
  the stack's `auditCursor` as `audit/<stack>/<ts>-<id>.json`, each preceded by the decision record a `decision.*`
  event names (`decisions/<stack>/<planId>/<decisionId>.json`), then advances the cursor; repeats are absorbed by the
  write-once put. Module `audit-export`: Object Lock at creation, versioning, default retention (`COMPLIANCE` for
  production, `GOVERNANCE` for disposable, 365 days), no public access, TLS only, SSE-S3, and `export` (steps) as
  `s3:PutObject` under `audit/` and `decisions/` only.

## Approver-supplied credentials

Credential slots let an apply run with access an approver lends, so Seifert itself needs no standing write access to the
target.

```yaml
credentials:
  slots:
    - id: prod
      accountId: "111111111111"
      mode: assume                    # | direct
      roleArn: arn:aws:iam::111111111111:role/seifert-apply-prod
      suppliedBy: { obligations: [platform] }
      actor: human
      principalBinding: identity-center
```

- **Arming.** Credentials may come with an approval but are used only when every obligation is met and every slot holds
  credentials that are still valid: `AWAITING_APPROVAL → AWAITING_CREDENTIALS → ARMED → apply`. Credentials that would
  not last `minRemaining` are refused at arming. Armed jobs wait for the lease only until their credentials' deadline,
  then go to `CREDENTIALS_EXPIRED`.
- **`assume` mode** uses the approver's credentials only to call `sts:AssumeRole` into the slot role, with
  `SourceIdentity` and Seifert's session tags. The target role's trust policy accepts only human principals (for example
  Identity Center permission-set roles), never Seifert's own roles. Role chaining caps the session at **1 hour**; longer
  applies need `direct` mode.
- **Validation at submission:** `sts:GetCallerIdentity` (account must match), principal binding (the caller ARN must map
  to the approver's canonical principal), a trial `AssumeRole` in `assume` mode, and the expiry check.
- **Storage:** the vault encrypts with KMS under the context `{jobId, planId, slot, principal}`, `jobId` being the plan
  job's (S8). The key policy lets only the runner role decrypt, with the condition `kms:EncryptionContext:jobId ==
  ${aws:PrincipalTag/seifert:job}`, or (S8) `kms:EncryptionContext:planId == ${aws:PrincipalTag/seifert:plan}` for
  `purpose` `credentials`. The API
  can encrypt but never decrypt. Records carry a TTL at the credential's expiry and are deleted on completion, rejection,
  withdrawal, staleness or cancellation.
- **Supplying credentials:** the CLI (`seifert approve --with-credentials`) through the AWS SDK credential chain, or a
  dashboard drop code that the CLI redeems, so secrets never pass through the browser. Pasting into the dashboard
  (opt-in per stack) is Later.
- **Plans** use the stack's standing read-only role by default. Read slots filled by the requester are an option for
  sensitive accounts.
- **Later:** session policies derived from the plan (a coarse deny of untouched services) as a further reduction.

### Credential slots (S8)

`core/credential-slots.ts`, `core/stack-registry.ts` (`credentialSlotSchema`), `core/scheduler.ts`
(`supplyCredentials`, deletions, the lease wait), `core/workflow.ts` (the gate), `http/api.ts`, `runner/imds-endpoint.ts`
and `wiring.ts`, the CLI's `approve --with-credentials` and `lend`, `aws-signing/sts.ts`, modules `target-roles` and
`kms-vault`. Decided in S8 where the above was silent:

- **Slot schema.** `id`, `accountId`, `mode` (`assume` needs a `roleArn` in the slot's account; `direct` has none),
  `planRoleArn` (the read-only role a plan's slot profile serves, at the job role's path in the slot's account;
  required when the slot's account is not the stack's, else `planAccess` serves it), `suppliedBy.obligations`
  (required with an approval policy and naming its obligations; refused with `approval: none`), `actor` (`human`, the
  default, or `workload`; never `ai`), `principalBinding` (required: there is no default) and `minRemaining` (30m by
  default, at least 10m). At most 8 slots. `credentials.timeout` (24h by default) bounds the wait for them.
- **`assume` mode and `maxTimeout`.** A stack whose `maxTimeout` exceeds 1 hour is refused at
  `stacks.<name>.credentials.slots.<i>.mode` for an `assume` mode slot (role chaining caps the session), not clamped.
- **Principal binding.** `identity-center`: the caller is an assumed-role session of an `AWSReservedSSO_<set>_<16
  hex>` role; its session name (the Identity Center user name) maps to a canonical ID by `canonicalId`: `{ type:
  email }` (the string `identity-center` is this form; NFC-normalized and lowercased like a token's email) or `{
  type: prefix, prefix }` (`<prefix><name>`, never `email:`); `permissionSets` narrows the accepted sets. This
  trusts the Identity Center directory's user names. `mapping`: canonical IDs to exact caller ARNs (in the slot's
  account). Root credentials never bind. The bound ID must be the supplier's token's `canonicalId`.
- **Suppliers.** The `credentials:supply` scope on the stack (it is not implied by `plan:approve`), the slot's actor,
  and eligibility (the evaluator's: grants, actor, separation of duties) for one of `suppliedBy`'s obligations; with
  `approval: none` any principal with the scope and the actor. Eligibility, not an approval decision, so a slot is
  never unfillable when its obligation does not apply to a plan. A principal the binding can never map a caller to
  (not a key of `mapping`, or outside the namespace Identity Center names map into) is not a supplier either, so the
  queue, drop codes and lending refuse it before any credentials (decided 2026-12-25).
- **What is lent.** Temporary credentials only (`ASIA` key, session token, expiry); long-lived keys are refused. The
  expiry is the supplier's statement (STS does not tell another caller when a session ends), at most 36 hours away
  and at least `minRemaining`.
- **Validation at submission** (`POST /v1/plans/{planId}/credentials`): STS `GetCallerIdentity` in the stack's region
  (account equal to the slot's), the binding, a trial `AssumeRole` in assume mode with the parameters the runner will
  use (the approver's `SourceIdentity`, the three session tags with the plan job's ID as `seifert:job`, 15 minutes),
  the expiry. STS refusals reach the client by code only. The platforms supply the verifier (aws: STS over fetch and
  SigV4; standalone: `sts.endpoint`, else supplies are refused).
- **Vault context.** `{ jobId: <plan job's ID>, purpose: credentials, planId, slot, principal }`: the apply job may
  not exist when credentials are lent (an `auto` job is its own plan job). The key policy and the runner's grant let
  the job role decrypt when the context's `jobId` is its `seifert:job` tag, or when `purpose` is `credentials` and
  `planId` is its `seifert:plan` tag; every other decrypt is denied by two key-policy statements (no OR in one
  condition block). The API encrypts only.
- **When.** Credentials are accepted while the plan job is `AWAITING_APPROVAL` or `AWAITING_CREDENTIALS`, written in
  one transaction that also moves the plan job's version, so a concurrent rejection or staleness (which deletes the
  records) cannot leave one behind; a new supply replaces the slot's record; an armed plan takes none (renewal is
  Later).
- **Arming.** The gate (`AWAITING_CREDENTIALS`) arms when every slot holds a record of its mode, account and plan job
  that lasts `minRemaining`, and records the slots' `deadline` (the first `expiresAt - minRemaining`) and earliest
  `expiresAt` on the plan job; it ends the wait with `CREDENTIALS_EXPIRED` (`credentials-timeout`) after
  `credentials.timeout` from approval. An armed plan job of a stack with slots waits in the gate until the deadline
  and then ends `CREDENTIALS_EXPIRED` unless an apply applied it. An apply copies the deadline at submission (refused
  `credentials-missing` while a slot is not filled), waits for the lease only until it (`CREDENTIALS_EXPIRED`), and
  its hard deadline is `min(timeout, expiresAt - now - 5m)` (the margin covers clock skew and the SDK's refresh).
- **Deletion.** In the transaction of the event that ends their use: any end of an apply phase (one apply per
  lending), a terminal plan job (rejection, approval or credentials expiry, staleness, cancellation, failure), a
  withdrawal (the withdrawer's records), the staleness sweep. TTL at expiry remains the backstop.
- **The runner.** BeforeRun copies each slot's record onto the apply's `JobRecord.run.credentials`; the runner
  decrypts it under the context above, refuses a slot without one or of another mode or account, and serves it
  (`direct`), or the session it assumes into the slot role from it (`assume`, `SourceIdentity` the supplier's, the
  job's tags, re-assumed before it expires). The standalone runner serves `direct` slots only.
- **Slot roles** (`target-roles`, `slot_roles`): `slot-<id>` at `/seifert-slots/<deployment>/`, off the job role's
  path, trusting only the given human principals (with their accounts as principals and `aws:PrincipalArn`
  patterns), with a `SourceIdentity` and the three session tags, and denying every role of the deployment
  (`<deployment>-*` in the control account, `/seifert/<deployment>/*` anywhere). The aws platform refuses a slot
  `roleArn` on the job role's path. The approver's own policy must allow `sts:AssumeRole`, `sts:TagSession` and
  `sts:SetSourceIdentity` on the slot role.
- **The CLI** (`seifert approve --with-credentials`, `seifert lend <planId> [--slot <id>]... [--profile <p>]`) reads
  the approver's credentials without an AWS SDK: the environment (with `AWS_CREDENTIAL_EXPIRATION`, as `aws configure
  export-credentials --format env` prints), else the profile's Identity Center sign-in cached by `aws sso login`
  (`GetRoleCredentials` from the portal) or its `credential_process`. Static keys and `role_arn` profiles are refused.
  Without `--slot`, the plan's one unfilled slot. `seifert lend --drop-code <code> [--profile <p>]` (S10) redeems a
  dashboard drop code instead (see [The dashboard (S10)](#the-dashboard-s10)); pasting into the dashboard is Later.

## Dashboard

- **Build.** A Vite + React SPA and a Hono BFF over `core`. The `dashboard` role is a Node Lambda function of the AWS
  platform, attached to an ALB (OIDC authentication, `alb-lambda-target`) or reached through AWS Verified Access. The
  function verifies the proxy assertion itself and serves the SPA's built assets from its own bundle, so nothing is
  reachable without passing the proxy.
- **Limits.** An ALB caps a Lambda target's response at 1 MB, so the build fails when any asset exceeds a safe size
  (code splitting keeps chunks small). Log streaming uses cursor polling, not long-lived connections.
- **No background work.** Everything time-based (approval timeouts, credential expiry, notifications) lives in Step
  Functions, DynamoDB TTL and EventBridge, and the dashboard keeps no local state.
- **Security.**
  - Writes need `X-Seifert-Csrf: 1` and a JSON content type. Credentialed CORS is never enabled.
  - Approve and reject requests carry the plan hash and obligation fingerprints the page displayed, and are refused if
    they no longer match.
  - Approve, reject, unlock and cancel need a recent sign-in (`proxyAuth.recentAuth`, 900 s by default; see
    "Recent sign-in" below). WebAuthn confirmation for destructive tiers is Later.
  - Strict CSP, no third-party scripts, `frame-ancestors 'none'`.
- **Views.**
  - Stacks: lease holder, queue, standing warnings.
  - Job detail: timeline, logs, checks, excluded changes.
  - Plan viewer: changes grouped by module and by obligation, sensitive values masked.
  - Approvals: the obligation matrix, AI verdicts with their findings (listed under the verdict; tying them to the
    change list's addresses is Later), credential slots with expiry countdowns and drop codes for the CLI.
  - My queue, audit, and admin actions.
  - Configuration is read-only and shows the effective policy for a plan.

### The dashboard (S10)

`http/dashboard.ts` (the BFF), `http/api.ts` (the shared handlers with `entry: dashboard`), `packages/ui` (the SPA),
`platforms/aws` (`handler.ts`, `runtime.ts`, `deployment.ts`), `platforms/standalone/src/dev-proxy.ts`, modules
`alb-lambda-target` and `lambda-app`. Decided in S10 where the above was silent (those marked * need the user's
confirmation):

- **One app, two entry points.** The BFF is `createApiApp` with `entry: dashboard`, mounted under `/api`, so the
  dashboard runs exactly the API's handlers and schemas over the same core services. It adds: the CSRF rule (writes
  need `X-Seifert-Csrf: 1` and a JSON body, else 403 `csrf-required`), the recent sign-in rule, the security headers
  (CSP `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src
  'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `nosniff`, `no-referrer`, `DENY`, no CORS
  header ever) and the SPA's files (`index.html` for every non-API `GET`, `assets/<hashed name>` immutable), served
  only to an authenticated principal.
- **Views on both entry points (`stack:read`)**: `GET /v1/me`, `/v1/me/queue`, `/v1/stacks`, `/v1/stacks/{stack}`
  (state, queue with job statuses, valid plans, the registry entry read only), `/v1/stacks/{stack}/audit` (who acted,
  never the raw claims), `/v1/plans/{planId}` (the effective policy: the approval policy and slots now, the
  obligation scopes the plan was fingerprinted with, the preconditions, providers and provisioners the run saw),
  `/v1/plans/{planId}/changes` (pages of at most 200 changes and about 400 KB; `core/plan-view.ts` replaces every
  value marked by `before_sensitive` / `after_sensitive` at any depth, marks `after_unknown`, cuts strings over 2048
  characters), `/v1/jobs/{jobId}/progress?after=` and `/v1/jobs/{jobId}/log?phase=&offset=` (cursor polling; the log
  is the runner's redacted `<phase>-terraform.log`, written when the run ends, in 256 KiB pages).
- **No secondary index.** Every listing is per stack: the registry names the stacks, and each stack's queue, valid
  plans and audit are partitions of their own. "My queue" is the readable stacks' current plans waiting on the
  principal (an obligation it may approve now, by the evaluator's `decisionIssues`; a slot it may fill, by
  `supplierIssues`) and its own queued jobs; finished jobs by principal would need an index (Later, if wanted).
- **Recent sign-in*** (`proxyAuth.recentAuth`, always set: `{ maxAgeSec: 900, source: claims }` by default, 60 s to
  1 day): approve, reject, unlock and cancel (withdraw is not listed) are refused (403 `reauthentication-required`)
  unless the first of `claims` (default `auth_time`, then `iat`) is at most `maxAgeSec` old; an assertion with neither
  is refused (fail closed). `source: proxy-session` (aws-alb only) bounds the ALB's own authentication session
  instead: the aws platform sets the listener rules' `session_timeout` to `maxAgeSec`, so every request is within
  that long of the ALB's sign-in with the IdP. This exists because the ALB assertion carries the IdP's user info
  claims (no `auth_time`, documented) and is re-signed on every request with a lifetime of about 2 minutes, so
  neither claim says when the user signed in. With IdP single sign-on the ALB's re-authentication may be silent, so
  this is as strong as an `iat` check, not an `auth_time` one. **The API applies no recent sign-in rule***: Bearer
  tokens are bounded by each issuer's `maxLifetimeSec`, which a deployment sets short for human issuers.
  WebAuthn confirmation is Later.
- **Decisions carry what the page showed**: the SPA sends the plan hash and every named obligation's fingerprint
  from the approval view it rendered (`decisionBody`), and the shared handler refuses a mismatch (409).
- **Drop codes*** (`POST /v1/plans/{planId}/drop-codes`, dashboard only, `credentials:supply` and the supplier rules
  of the slot): a code `sdc_` + 32 base64url characters (192 random bits), valid 10 minutes, single use, shown once
  with the command `seifert lend --drop-code <code>`; the store keeps only its SHA-256 (`DROP#<sha256>`, TTL at
  expiry; ops `putDropCode`, `takeDropCode`). `POST /v1/drop-codes/redeem` (API only) takes the code and the
  supplier's temporary credentials **without a Bearer token** (one is refused): the code is the authentication, and
  the credentials must bind (`principalBinding`) to the principal the code was issued to; the supply then runs the
  S8 path (STS checks, vault, `supplyCredentials`) and deletes the code in the same transaction, so a second
  redemption fails. Unknown, used and expired codes get one answer (403). So secrets never pass through the browser,
  and the CLI needs no token of its own (token acquisition is Later). Pasting is Later.
- **Withdrawal after arming (disarm) stays Later.** An apply job for an armed plan is checked against the plan job
  (`ARMED`, approvals still met) at submission only; neither the lease acquisition nor BeforeRun re-checks it, and
  there is no store condition on another job's record (`checkJob`). A disarm (`ARMED` back to awaiting approval)
  could therefore race an apply already queued for the plan. Doing it safely needs the plan job's status and version
  in the apply's acquisition and start transactions in every store adapter, and cancelling queued applies of the plan;
  an `auto` job leaves `ARMED` at once (`apply.queued`). Until then withdrawal ends at arming (decided 2026-12-25).
- **The SPA** (Vite 8 + React 19, no router, state or CSS library; no Vite React plugin: Vite's own transform
  handles JSX, the plugin would add Babel for Fast Refresh only). It shares no code with the server packages (the
  layering check refuses `@moriyoshi/seifert-*` imports there), so `api-types.ts` mirrors the response shapes by
  hand. One chunk per page and React apart; the build fails when any emitted file exceeds 512 KiB (`assetBudget` in
  `vite.config.ts`: the ALB's Lambda response limit is about 1 MB, errtraq's real-ALB run passed 1,010,000 bytes and
  failed 1,060,000, and a binary body grows by a third in base64). No inline script (the module preload polyfill is
  off). `seifert build` puts `packages/ui/dist` under `ui/` in the dashboard function's ZIP (refused when it is not
  built).
- **AWS: ALB OIDC first*.** The aws platform exposes the dashboard only through `platform.config.dashboard.alb` (an
  existing HTTPS listener, a host, a priority, and `auth`: `oidc` with `clientSecretVariable` naming a sensitive
  variable, `cognito`, or `forward-only`); `lambda-app` calls `alb-lambda-target` (a Lambda target group, the invoke
  permission for that group only, `/api/*` with `deny` and a catch-all with `authenticate`, the `seifert-<name>`
  cookie, `session_timeout`). The function has no URL; the handler takes ALB events (multi-value headers) for the
  dashboard and HTTP API events for the api only. `proxyAuth.preset` must be `aws-alb` with sign-in at the ALB,
  `aws-verified-access` with `forward-only` (an internal ALB behind a Verified Access endpoint the operator creates:
  the `verified-access` module is Later), and a literal `proxyAuth.signer` must be the listener's load balancer. The
  OIDC client secret is part of the listener rule and so of the Terraform state (as in errtraq).
- **Standalone: a development proxy.** `platform.config.dashboard: { port, devUsers }` serves the dashboard on its
  own loopback port. With `proxyAuth.preset: dev` the platform's development proxy (`dev-proxy.ts`) signs a listed user
  in at `/_dev/login` (a cookie with the name and the sign-in time) and adds a fresh ES256 assertion
  (`x-seifert-dev-assertion`, a key made at start, `auth_time` the sign-in time) to each request after dropping any
  the client sent. The `dev` preset takes no keys, issuer, audience or header in configuration, and the aws platform
  refuses it at `proxyAuth.preset`.

## Deployment config and infra generation

Forked from errtraq (`packages/infra-gen`, the stack model, schema, validation and requirement mechanics in `core`, and
a subset of the HCL modules). Each forked file starts with a provenance note naming the errtraq commit it came from, and
`THIRD_PARTY_NOTICES.md` records the fork.

- **Kept from errtraq:** selections and descriptors, `out()` / `output()` references, providers and variables,
  `DeploymentView`, module and runtime dependency graphs, `protection: production | disposable`, the environment-size
  budget check, path-named validation errors, and the generator itself.
- **Replaced:** the port kinds and the role-by-port requirement table now describe Seifert's ports and roles: `api`,
  `steps` (the workflow step handlers), `runner`, `dashboard`, `reviewer`. Grants are derived from the requirement rows; nothing
  is hand-written. S7 adds the port kind `audit` (row `audit` `export` for `steps`) and the row `orchestrator`
  `signal` for `steps`.
- **HCL modules.** Forked: `lambda-app` (adapted in S6c), `dynamodb`, `s3`, `kms-signing-key`, `alb-lambda-target`,
  `private-network` (errtraq's `static-site` was removed in S10: the dashboard function serves its own assets). New:
  `step-functions`, `ecs-runner`, `api-gateway`, `github-app-secret`, `s3-source`, `kms-vault`, `eventbridge-notifier`
  and `audit-export` (S7), `reviewer-lambda` and `reviewer-http` (S11a), `reference-reviewer` (S11b), and `target-roles`
  (installed in each target account: the read-only plan role, the target role, and the slot roles' trust policy);
  `lambda-runner` and `runner-job-role` (S9); `verified-access` is Later (S10 fronts the dashboard with ALB OIDC).
- **Build.** `seifert build` produces the Lambda bundles (the dashboard function's with the SPA under `ui/`, S10) and
  the runner image context.
  `seifert infra generate` writes the Terraform root. See [Platforms, the deployed runtime and the CLI
  (S6c)](#platforms-the-deployed-runtime-and-the-cli-s6c).

### Platforms, the deployed runtime and the CLI (S6c)

`packages/platforms/aws`, `packages/platforms/standalone`, `packages/adapters/executor-local`, `packages/cli`,
`deployments/aws-example`.

- **Validation hooks.** A platform manifest may carry `deploymentIssues(deployment)`, run after the generic checks
  of a structurally valid deployment; issues name their setting. Generic: an `api` role without `issuers` (an empty
  list counts as none) is refused at `issuers`, a `dashboard` role without `proxyAuth` at `proxyAuth`. The
  `DeploymentView` gives descriptors the deployment's `name`, its other `selections` (path, id, kind, config) and
  `settings` (`issuers`, `proxyAuth`, `backstopMargin`), so a descriptor can wire other selections' outputs
  without their code.
- **`backstopMargin`** (deployment, optional, at least `1m`, `10m` by default) is the scheduler's default margin;
  `deploymentRegistryOptions` carries it and the executors' `minBackstopMarginSec` into the registry compile.
- **The aws platform** composes exactly `store-dynamodb`, `orchestrator-sfn`, at most one `executor-ecs` and one
  `executor-lambda` (S9, see [Several executors (S9)](#several-executors-s9)), `source-github-app` and `source-s3`, `blob-s3`, `vault-kms` and optionally `signer-aws-kms`;
  optionally (S7) `notifier-eventbridge` or `notifier-github-pr` and `audit-s3`; anything else is refused at its
  slot (`executors.<key>`, `sources.<key>`, ...), as are the `dev` proxy preset and a deployment margin below the ECS stop path at `backstopMargin`. S11a adds `reviewer-lambda` and `reviewer-http` at `reviewers.<name>`; S11b deploys the `reviewer` role as hosted reference reviewers (see [The reference reviewer (S11b)](#the-reference-reviewer-s11b)). It
  deploys `api`, `steps` and `dashboard` (S10) as Lambda functions `<deployment>-<function id>` (`lambda-app`), the
  api behind an HTTP API (`api-gateway`), the dashboard behind an existing ALB listener (`alb-lambda-target`); the runner role is no function, its grants go to the shared job role (`runner-job-role`, S9).
- **The deployed runtime** is the platform's own composition, not errtraq's generic `constructDeployedStack`:
  Seifert's adapters take a runtime config (`create(config, bindings)`) that differs from their selection config,
  so the platform builds each from the environment its module sets. Every control-plane function runs one handler
  that dispatches by event (an HTTP API event to the api app, `{ step, state }` to the workflow) for the roles in
  `SEIFERT_ROLES`. Environment: the adapters' bindings, `SEIFERT_DEPLOYMENT`, `SEIFERT_SOURCES` (each `sources`
  key's adapter and config, with the App key's secret ARN), `SEIFERT_EXECUTORS` (steps: each executor's
  `run_task_settings`), `SEIFERT_ISSUERS` (api) and `SEIFERT_PROXY_AUTH` (dashboard) as JSON,
  `SEIFERT_BACKSTOP_MARGIN_MS`, and `SEIFERT_REGISTRY` / `SEIFERT_REGISTRY_SHA256`. A missing or malformed value
  stops the start, naming it. Lambda allows 4 KB of environment per function: the platform counts each function's
  (references as 256 bytes) and refuses more, and the authentication settings alone may take 3072 bytes. They are
  rendered by Terraform, so they may hold literals, `variable()` and `signerPublicJwks()`, never `env()`.
- **The registry** is compiled by the CLI (`parseStackRegistry` with `deploymentRegistryOptions`: the executors,
  the sources, the default margin, the runner image's Terraform version and `generators: {}`), then the platform's
  checks (aws: every role at `/seifert/<deployment>/` in the stack's account), written as canonical JSON next to the
  generated root (`registry.json`, the platform's `artifact(REGISTRY_ARTIFACT)` input) and delivered by
  `lambda-app` as the object `registry/<sha256>.json` in the blob bucket. Each function may read exactly that
  object, checks its SHA-256 and parses it again; a new registry is a new object and a new configuration.
- **Module wiring without cycles.** The function platform takes the state machine's ARN, so the state machine
  invokes the steps function by its name; the job role holds the vault's policies, so the vault names the job role.
  `executor-ecs` renders the state machine's `ecs:runTask.sync` arguments (`toStatesParameters(runTaskRequest(...,
  STATE_MACHINE_RUN))`, `STATE_MACHINE_RUN` now in `core`) with placeholders the `ecs-runner` module replaces
  (`states_run_task`), which `orchestrator-sfn`'s descriptor embeds in the definition.
- **Runner egress.** A security group allows addresses and prefix lists, not host names: `ecs-runner` allows HTTPS
  to `0.0.0.0/0` by default and can be narrowed (`egressCidrBlocks`, `egressPrefixListIds`, for example the S3
  gateway endpoint's list) where the network reaches the AWS endpoints privately. An allow-list of
  `api.github.com` and `codeload.github.com` needs an egress proxy or AWS Network Firewall (Later).
- **The standalone platform** is one Node process: the api on a loopback port, `orchestrator-inprocess`,
  `store-sqlite`, `blob-fs`, `vault-local` (its key from a runtime environment value, written to a 0600 key file
  for the runner), `executor-local` and optionally (S7) `notifier-local-events` (events appended once by ID to
  `<stateDirectory>/events.jsonl`); it has no audit archive (refused at `audit`). It serves on a second loopback port an S3-compatible archive server
  (`<state>/archives/<bucket>/<key>`, versioned by content, old versions kept once reported) that the
  `source-local-archives` selection reaches with `source-s3`'s code, so the runner pulls a pinned version through
  the Source port, and a Terraform `http` backend (`/_state/<stack>`, with `LOCK`/`UNLOCK`), so stacks keep remote
  state. It has no cloud: the runner's `SEIFERT_BACKEND=local` uses the same SQLite file, blob directory and key
  file, assumes no job role, lends Terraform no credentials and makes no caller-identity check. GitHub sources are
  refused there. `seifert standalone serve --deployment <file> --registry <file>` starts it (with the dashboard when
  the roles include it), prints where each part listens and the development proxy's sign-in links, and runs until
  SIGINT or SIGTERM; it takes the Terraform version from the process-mode executors' binary (`--terraform-version`
  otherwise) and refuses a deployment of another platform at `platform`. `deployments/standalone-example` is a
  deployment for it with the dashboard, two development users, a one-stack registry and the demo stack's source.
  Its clients authenticate with the **local issuer** (`localIssuer({ stateDirectory, grants })` from the standalone
  platform): `iss` `http://localhost/seifert-local-issuer` (`LOCAL_DEV_ISSUER`), ES256 with the public key inline and
  the private one in `<stateDirectory>/local-issuer.jwk` (0600, made on first load), canonical IDs `local:<sub>`,
  `actor_type: human` a human and anything else a workload, tokens of at most a day. `seifert standalone token
  --deployment <file> [--sub <id>] [--human] [--claim name=value]... [--ttl 1h]` mints one. The aws platform refuses
  the local issuer at `issuers.<i>.issuer`.
- **The development chat room** (`platform.config.dashboard.chat: true`, the example sets it) is a channel at
  `<dashboard>/_dev/chat`, served by the development proxy for a signed-in dev user (signed out: the sign-in page),
  for trying approvals the way a chat integration would offer them. Seifert's messages are the notifier's events
  (`notifier-local-events`' `events.jsonl`: stage opened with Approve and Reject buttons, decision recorded, gate
  ended, job finished), so nothing else can post as Seifert; people's messages go to `<stateDirectory>/chat.jsonl`
  under the session's user, written as JSON with `X-Seifert-Csrf: 1` and shown as text only. The room makes no
  decisions: its page reads `/api/v1/plans/{id}/approval` and posts `/api/v1/plans/{id}/decisions` (bound to the
  hash and fingerprints it read) as the signed-in user, so the dashboard's eligibility, separation of duties and
  recent sign-in rules apply unchanged. Commands: `approve|reject|withdraw <plan> [obligation...] [: comment]`,
  `status <plan>`, `help` (a plan by its ID or a unique start). It needs the dev users and the local events
  notifier (refused at `platform.config.dashboard.chat` otherwise); the aws platform has no such option.
- **`executor-local`** (named for both of its modes) starts the runner as a child process (`process`) or as `docker
  run` of the runner image with a read-only root, a tmpfs `/tmp`, no capabilities and the values passed by name
  (`docker`); the child's environment is built from nothing; `cancel` is SIGTERM, then SIGKILL after a grace; runs
  live in the process's memory.
- **The CLI** (`seifert`): `validate`, `build` (the handler bundled by esbuild into deterministic ZIPs, the runner
  bundle, and the image context: the Dockerfile, the bundle and one provider set per distinct allowed provider and
  constraint, locked for linux_amd64 and linux_arm64 with `--lock-providers`), `infra generate` (the root, the
  registry, optionally the vendored modules); and the API client `plan`, `apply`, `status`, `cancel`, `unlock` over
  `http/api-schema.ts` with a Bearer token from `--token`, `--token-file`, `SEIFERT_TOKEN` or `SEIFERT_TOKEN_FILE`
  (https only, plain http to loopback). A deployment or registry module is loaded by bundling it with esbuild; a
  registry may also be JSON (YAML would need a parser dependency).
- **The runner image** pins both base images by the digest of their index and terraform by the checksums of its
  signed `SHA256SUMS`; `RUNNER_IMAGE_TERRAFORM_VERSION` (`packages/runner/src/image.ts`) is what the registry is
  compiled against, and a test keeps the Dockerfile in step.

### Self-management

The first installation is a plain `terraform apply` of the generated root. After that, Seifert can be registered as a
stack of itself. Its own stack carries stricter obligations, plus a `protection: production` precondition that refuses
to destroy its table, its KMS keys and the audit bucket.

## Security posture

- **The language choice is not the main risk.** Terraform providers and repository code are a far larger trust
  surface than the runner's language; the provider allow-list, the mirror, provisioner exclusion, the credentials
  endpoint and egress limits address them.
- **Supply chain (the main reason Go was considered):**
  - minimal dependencies (zod, Hono; the AWS SDK only in the runner)
  - pnpm with lifecycle scripts disabled except an explicit allow-list (`onlyBuiltDependencies`)
  - `minimumReleaseAge` for new versions, a frozen lockfile in CI, and npm provenance checks
  - deployed artifacts are esbuild bundles on distroless bases, with no `node_modules`
- **Runtime validation.** TypeScript types disappear at run time, so every untrusted input (tokens, plan JSON, requests,
  configs) is validated with zod at the boundary. Claim and policy merging reject `__proto__` and similar keys, and the
  matcher and merge code are fuzzed and property-tested.
- **The runner's own credentials out of configuration's reach.** Terraform's environment is built from an
  allow-list, the base credentials (Lambda) or the way to them (ECS) are handed over to a re-executed runner and
  checked absent from every readable `/proc/<pid>/environ` before any job work, and the providers that could call a
  credentials endpoint themselves (`http`, `external`) are refused on every stack (S9).
- **Least privilege.** Grants are derived from requirement rows. Runner sessions are confined to their own job by
  session tags. The API cannot decrypt the vault. Seifert has no standing write access when slots are used.
- **Audit.** Every change in CloudTrail carries `SourceIdentity` and Seifert session tags. Decisions and jobs are
  exported to S3 with Object Lock (S7, [The gate (S7)](#the-gate-s7)). The approval evaluator, the grant matcher and
  claim matching are property-tested (seeded, no dependency): input order and foreign decisions never change the
  result, decisions that may not count change nothing, more eligible approvals never unmeet a policy, AIs alone never
  arm a destructive plan, and the matcher never matches through the prototype.

## Milestones

| Slice | Content |
|---|---|
| S0 | Workspace, layering check, quality gate; fork the provisioner (`infra-gen`, deployment model, schema, validation mechanics), `aws-signing`, signer adapters, and the HCL modules listed above |
| S1 | `core` domain: job state machine, plan JSON schema, fingerprints and tiers, preconditions and merge, provider allow-list, provisioner exclusion (pure); confirm the `removed`-block behavior against real Terraform output |
| S2 | Auth: forked verifier, issuers and presets, grants, scopes, `proxyAuth` (plus `aws-verified-access`), principal canonicalization and actors |
| S3 | Runner: deadline supervisor, Terraform driver, credentials endpoint, environment scrubbing, redaction, runner image with mirror; settle the multi-slot credential mechanism; source scan for `removed` blocks with provisioners |
| S4 | Store and scheduler: DynamoDB and SQLite adapters, queue, lease, fencing, staleness; contract suites, plus a concurrency test asserting applies never overlap |
| S5 | Sources: GitHub App and versioned S3; generator steps |
| S6 | API, Step Functions orchestrator, ECS executor end to end; deployment modules; verify that Step Functions stops ECS tasks on timeout and abort |
| S7 | Approvals: obligations, stages, quorum, carry-over, the gate, notifier adapters (EventBridge, GitHub PR) |
| S8 | Approver credentials: slots, validation, vault, arming, CLI and drop codes |
| S9 | Lambda executor and several executors per deployment; the base credential handover on Lambda and ECS (CodeBuild dropped, 2026-12-25) |
| S10 | Dashboard, read-only views first, then approval and admin actions |
| S11 | Managed AI reviewers, the reviewer evaluation set, the reference LLM reviewer. S11a: the Reviewer port, the review bundle, `reviewers` in the deployment, the workflow's Review step, `reviewer-lambda` and `reviewer-http`, the evaluation set and its gate, verdicts in the dashboard. S11b: the reference LLM reviewer |
| Later | Generators as a separate credential-free executor run, and errtraq packaging; token issuer for machine clients (AWS IAM bridge); session policies derived from plans; other clouds and IaC tools |

## Decided (2026-12-25, confirming the S7 defaults)

- Approvals come through Seifert's API and CLI only (the dashboard adds a channel in S10); GitHub, EventBridge and
  Slack are outbound notifications only, nothing is mirrored in.
- An AI counts only where an obligation's `ai` or `any` count names it in `reviewers`, and never alone for a
  destructive plan.
- The requester for separation of duties is the submitting token's `canonicalId`; commit and PR authors are not
  considered (Later).
- No checked-in obligation files: obligations come from the registry only.
- `workload` principals never count towards an obligation.
- Withdrawal is possible until the plan is armed; disarming an armed plan is for S10 (S10: kept Later, see
  [The dashboard (S10)](#the-dashboard-s10)).
- "Destructive" is the tier `destructive`, any delete or replace, or an unreadable summary.
- Carry-over is explicit (`carryOverFrom`); Seifert never picks the earlier plan itself.

- (S9, confirmed 2026-12-25) One job role shared by every executor, owned by the platform's module through
  `runner-job-role`; at most one executor per adapter per deployment; Lambda jobs capped at 840 s (the function's 900
  less the exit grace); the Lambda runner refuses to run, with no fallback, when any readable `/proc/<pid>/environ`
  holds its base credentials. `http` and `external` are refused on every stack. ECS hands its base credentials over
  as Lambda does, with no init process. CodeBuild is dropped.

- (S11b, confirmed 2026-12-26) The reference reviewer is a program in `packages/reference-reviewer` beside the runner,
  not an adapter. Bedrock goes through the base SDK with a SigV4 fetch (`aws-signing`), not `AnthropicBedrockMantle`
  and the AWS SDK tree (accepted; still unverified on AWS). One verdict JSON schema in core serves both backends and
  the config digest. A hosted reviewer is configured on its `reviewer-lambda` selection (`reference`), one function per
  reviewer, `<deployment>-reviewer-<name>`. A `--local` evaluation with the same judging configuration counts for the
  hosted reviewer. `testOnly` records (the `claude-cli` backend) are refused on every platform. The CLI backend is
  isolated with `--safe-mode` and `--setting-sources ""`, without `--bare`. A hosted `timeoutSec` above the function's
  timeout is refused, not clamped. The reviewer's own abstention carries its reason (and any serving fallback) in the
  rationale. `InfraDescriptor.inputs` takes the selection's path as a third argument.

- (S10, confirmed 2026-12-25) No recent sign-in rule on the API: Bearer tokens are bounded by each issuer's
  `maxLifetimeSec`. ALB OIDC is the first IAP; Verified Access only as `forward-only` in front of an operator-made
  endpoint (the `verified-access` module stays Later). Behind the ALB, the session bound (`recentAuth.source:
  proxy-session`, 15 minutes in the example) is the recent sign-in limit, accepted as no stronger than an `iat`
  check; an IdP carrying `auth_time` or WebAuthn may strengthen it Later. Drop code redemption takes no Bearer token:
  the code and the credentials' principal binding are its authentication.

- (S11a, review of 2026-12-26, relayed with the follow-up brief) Kept: one verdict per plan and reviewer, no second
  attempt; a reviewer is asked when its stage opens, for the obligations no carried approval covers; the bundle
  carries the masked resource changes, not the whole plan JSON; the registry compile enforces the evaluation gate and
  the aws runtime re-checks names only; an AI rejection ends the plan under `rejectPolicy: end`; the `reviewer` role
  is refused until S11b. Changed: up to 10 reviewers, asynchronous reviews of up to 1 hour with signed verdicts at
  the API, requests signed through the `Signer` (or MACed; `auth` has no default), and an explicit consensus rule for
  the evaluation (see [Managed reviewers (S11a)](#managed-reviewers-s11a)).

- (S8, confirmed 2026-12-25) Lent credentials are bound to the plan job's ID and decrypted by the apply's runner
  through its `seifert:plan` tag; `suppliedBy` means eligible for a listed obligation, not having approved (with
  `approval: none`, any principal with `credentials:supply`); `principalBinding` has no default; an `assume` slot on a
  stack whose `maxTimeout` exceeds 1 hour is refused, not clamped; only temporary credentials, at most 36 hours; one
  apply per lending, no renewal of an armed plan.

- (S11a follow-up, confirmed 2026-12-26, relayed with the S11b brief) The verdict callback under the plan
  (`/v1/plans/{planId}/reviews/{reviewer}`), authenticated by the reviewer's signature plus the secret attempt key;
  a bad verdict for a known attempt uses up the reviewer's one decision as `abstain`; delivery bounded at 30 s; the
  bundle as JSON text with its digest over its bytes; `reviewer-lambda` bundles of 160 KiB by default and 192 KiB at
  most, with events over 256,000 bytes refused before sending; HMAC for `reviewer-lambda` too; the evaluation
  policy per reviewer with `caseQuorum` `floor(runs / 2) + 1` by default; `SEIFERT_ECS_RUNNER` dropped; at most 10
  reviewers, principals `reviewer:<name>`, and the example's placeholder verdict key (replaced in S11b by the hosted
  reviewer's KMS key).
- (Decided by the user 2026-12-26) When a required managed reviewer abstains, the gate ends at once (`REJECTED`,
  `unmeetable`) instead of waiting for the approval timeout. "Required" is read as the obligation becoming unmeetable:
  with `ai: 1, reviewers: [a, b]`, `a` abstaining still leaves `b`.

## Open questions

- Which identity provider issues human tokens, and where do groups come from?
- Is AWS IAM Identity Center how approvers obtain credentials? S8 implements both bindings (`identity-center` with
  an email or prefix mapping, and an explicit `mapping`); a slot must name one. Which one deployments use, and
  whether Identity Center user names are email addresses there, is still open.
- Do any stacks routinely apply for longer than an hour? Until answered, an `assume` mode slot is refused for a stack
  whose `maxTimeout` exceeds 1 hour (S8); such stacks need `direct` mode.
