# TODO

- S11b (built, ARCHITECTURE.md "The reference reviewer (S11b)"): run the evaluation against the real model before
  any obligation names the reference reviewer; the user decides (it costs money and needs their API key). Commands
  and the cost estimate are in JOURNAL.md 2026-12-26 "S11b". The example deployment stays refused until a real record
  exists. (The test-only `claude-cli` run passed on 2026-12-26: JOURNAL.md "The evaluation set through the claude
  CLI"; it does not replace this.)
- Not verified (S11b, needs AWS or the real model): a real Claude API call (structured output with
  `output_config.format`, `output_config.effort`, the system prompt cache breakpoint actually caching, `stop_details`
  on a refusal, the `server-side-fallback-2026-07-01` beta with `fallbacks: "default"`); Bedrock entirely: SigV4
  with service `bedrock-mantle` from `aws-signing` against `https://bedrock-mantle.<region>.api.aws/anthropic`, and
  the IAM grant (`bedrock-mantle:CreateInference` is documented, its resource ARN format is not, so it is on `*`:
  narrow it once known); KMS `Sign` with `MessageType: DIGEST` by the function role (winterbaume's `Sign` returns no
  ECDSA signature) and the module's `verdict_jwks` from a real key; the hosted function with its IAM role, VPC
  attachment and `aws_lambda_function_event_invoke_config` (retries 0, event age 3600); the steps role invoking it by
  name; a review near the 900 s function timeout.
- Later (S11b): a reviewer that serves several names from one function; the client-side refusal fallback middleware for Bedrock (fallbacks are
  refused there); the reference reviewer's own token usage and cost in the evaluation record.
- Later (S11a): the source diff since the last applied SHA in the review bundle; commit messages from the sources
  (the bundle has the field, only the evaluation set fills it); an age limit or a schedule for re-running a
  reviewer's evaluation; findings tied to addresses in the plan page's change list (they are listed under the verdict
  today); a second attempt at a review after a transport error (one verdict per plan and reviewer, a re-plan asks
  again); rotating the signer's key with an overlap (`GET /v1/keys` serves one key); a published verdict JSON schema
  and a reviewer SDK beyond `verifyReviewRequest` and `signVerdict`.
- Not verified (needs AWS, S11a): the `Review` Task (`lambda:invoke` with `InvocationType: Event` in JSONata
  Arguments) and Lambda's asynchronous retries of the steps function; `reviewer-lambda`'s `Event` invocation of a real
  function with the module's IAM policy and a qualified ARN (winterbaume ran an unqualified ARN without IAM); the
  asynchronous payload limit (assumed 256 KB); KMS signing of review requests by the steps role (`signer steps
  sign`); the HTTP API passing a verdict POST without an Authorization header to the api function; `SEIFERT_API_URL`
  from a real HTTP API.
- winterbaume (v0.2.12): STS mints access key IDs with lowercase letters (`ASIAwgHK...`), which Seifert's lent
  credential check refuses (`^ASIA[A-Z0-9]{12,124}$`), so the opt-in lent-credentials case of
  `winterbaume.emulated.test.ts` fails there until it is fixed (filed as moriyoshi/winterbaume#98). Also: `HeadObject` omits `x-amz-meta-*` (filed as moriyoshi/winterbaume#96), so one Blob contract
  case fails there; re-run `contract.emulated.test.ts` of `blob-s3` once it is fixed. Later on winterbaume: lent credential slots
  through the real runner, `notifier-eventbridge`'s contract
  (needs a rule and a target to read deliveries back), Step Functions with the real definition (#97 is merged as
  moriyoshi/winterbaume#99, not yet released: the `steps` function as a zip Lambda with `SEIFERT_AWS_ENDPOINT`, a
  runner stub Lambda that claims and reports through the store, then the runner image as a container-image Lambda;
  `ecs:runTask.sync` is still unsupported there).
- Flaky under full-suite load (seen 2026-12-27, each passes alone): `reference-reviewer` `claude-cli.test.ts` "kills
  the child at the review's deadline" (the killed fake CLI has not written its log yet: ENOENT) and `review.test.ts`
  "abstains when 500s last beyond the review's deadline". Make both independent of timing.
- Later: multipart uploads in `blob-s3` for objects over one `PutObject` (`maxObjectBytes`, 256 MiB by default);
  KMS throttling (`ThrottlingException`) is not in `aws-signing`'s retry codes for `kms` and `ecs`.
- Later (S10): directory resolver adapters (Google Directory, Okta, Entra Graph, with a short cache) once the IdP is
  chosen; the port, the static resolver and the hook in `http/auth.ts` are built. WebAuthn confirmation for
  destructive tiers in the dashboard.
- Later: minting Seifert tokens (the token issuer for machine clients); the claim set is fixed in
  `seifertTokenClaimsSchema`.
- Later (S10): a secondary index only if finished jobs by principal or a cross-stack job history is wanted; every S10
  view reads per stack.
- Later (decided 2026-12-23): generators as a separate executor run with no cloud credentials beyond writing its own
  artifact prefix; the plan job takes the generated root checked by its digest. Package errtraq (its packages and
  `errtraq build` output) then. Until then the CLI passes `generators: {}` to `parseStackRegistry` (S6).
- Later: recover locals in the source scan, so `config-graph` need not treat each module's locals as one opaque node.
- Later: follow provider configurations in `config-graph` (plan JSON `configuration.provider_config` and each
  resource's `provider_config_key`); today the exclusion verification round catches a dependency missed that way.
- Later: `states` and `ecs` throttling codes in `aws-signing`'s retries (Step Functions `ThrottlingException`).

- Not verified (needs AWS, S10): the `aws-verified-access` preset against a real instance (raw `r||s` signatures, the
  base64 padding, the Identity Center claim layout); the documentation check is done (ARCHITECTURE.md
  "Authentication"). The dashboard behind a real ALB: ALB events with multi-value headers and query strings, the
  `/api/*` deny rule, `session_timeout`, the 512 KiB asset budget against the real response limit, the function
  reading `ui/` from its ZIP, the OIDC sign-in with a real IdP.
- Later (S10): the `verified-access` module (instance, trust provider, group, an endpoint on an internal ALB); today
  `dashboard.alb.auth: forward-only` expects the operator to create them.
- Not verified (needs AWS, S6 milestone): that Step Functions stops ECS tasks on `States.Timeout` and abort; that
  `ecs:runTask.sync` accepts `ClientToken`, `Tags`, `StartedBy` and JSONata `TimeoutSeconds` as rendered; real KMS
  key policies with `${aws:PrincipalTag/seifert:job}` in deny conditions and the role named by ARN in a condition;
  Fargate accepting the task definition (read-only root, `/tmp` volume, no init process, no capabilities); STS
  AssumeRole with the trust conditions of `ecs-runner` and `target-roles` (including `aws:RequestTag` equal to
  `${aws:PrincipalTag/...}` in an identity policy across accounts); IAM accepting a trust policy whose principal is a
  role in another account that must already exist; Lambda with the ESM handler bundle; the HTTP API; the registry
  object read; Secrets Manager `GetSecretValue` over `aws-signing`. Deploy the example and run a plan and an apply.
- Later: an egress proxy or AWS Network Firewall for a host-name allow-list (`api.github.com`, `codeload.github.com`,
  the S3 endpoints); a security group can only narrow by address and prefix list (`egressCidrBlocks`,
  `egressPrefixListIds`).
- Later: GitHub sources on the standalone platform (a file secret source for the App key); YAML registries in the CLI
  (needs a parser dependency); token acquisition in the CLI (device-code flows, GitHub Actions' OIDC request); the
  standalone platform's docker-mode e2e (its archive and state servers listen on loopback only, which a container
  cannot reach); reading the lock of backends other than `s3` in the force-unlock job.
- Not verified (needs AWS, S9): that real Lambda's init keeps the base credentials out of every readable
  `/proc/<pid>/environ` (the runner refuses to start otherwise: if it does, the Lambda executor cannot run); a
  container image function with `process.execve` in the runtime; the `lambda:invoke` Task with JSONata Arguments and
  `TimeoutSeconds` and its error names for a function error; `x-amzn-RequestId` of an `Event` invocation being the
  runtime's `Lambda-Runtime-Aws-Request-Id`; the job role trusting several base roles; VPC attachment with the
  inline ENI policy; Lambda setting the ECR repository policy for the image.
- Not verified (needs AWS): tini as PID 1 on Fargate (the `execve` into tini, SIGTERM from `StopTask` forwarded to
  the runner).
- Not verified (needs AWS, S9 follow-up): what real Fargate puts in the container's environment besides the relative
  URI and the metadata variables, and that nothing else in the task's PID namespace holds them (the runner refuses
  to start otherwise, so the ECS executor would not run); `process.execve` as PID 1 on Fargate; `StopTask`'s SIGTERM
  reaching the runner as PID 1; base credentials refreshed from the container endpoint over a job of several hours.
- Later (S9): several executors of the same adapter (the `ecs-runner` and `lambda-runner` resources are named after
  the deployment, so the aws platform takes one of each). (The unused `SEIFERT_ECS_RUNNER` binding was dropped in the
  S11a follow-up.)
- Later: separation of duties against the commit and PR authors (the requester is the token's `canonicalId` only).
- Later: `replanOnStale` (refused when `true`): re-plan a plan made stale by another apply with `carryOverFrom` set;
  the steps role would need `orchestrator` `start`.
- Later (decided not to build in S10): withdrawal after the plan is armed (disarm). Needs the plan job's status and
  version checked in the apply's acquisition and start transactions (a `checkJob` store op in every adapter) and the
  plan's queued applies cancelled; today a decision needs AWAITING_APPROVAL, and an armed plan whose approvals expired
  is refused at apply submission only (not at acquisition).
- Later: a plan made stale while its gate waits ends at the gate's next wake (at most 6 hours), not at once: the
  sweep does not resume waiting gates.
- Later: `notifier-slack`; more than one notifier per deployment (one `notifier` slot today); GitHub PR comments
  (commit statuses only today; a status redelivered out of order may show an older state).
- Later: the audit export runs after Finalize and the gate only, so events of a stack without job activity (an unlock
  request) wait for its next job; a scheduled sweep (EventBridge Scheduler) and exporting other stacks' cursors.
- Not verified (needs AWS, S7): GateWait as `lambda:invoke.waitForTaskToken` with JSONata `TimeoutSeconds` from
  the state and its `States.Timeout` catch; the Notify catch's JSONata (`$sift`); `SendTaskSuccess` from the steps
  role; EventBridge `PutEvents` with the `events:source` condition; S3 conditional `PutObject` (`If-None-Match: *`)
  with `x-amz-checksum-sha256` on an Object Lock bucket with default retention; the GitHub commit status API with an
  App installation token limited to `statuses: write`.
- Not verified (needs AWS, S8): STS `GetCallerIdentity` and the trial `AssumeRole` (session tags, `SourceIdentity`,
  15 minutes) with real Identity Center session credentials; the assumed-role ARN layout of `AWSReservedSSO_*` roles
  and their session names in a real Identity Center; the `kms-vault` key policy's two deny statements (decrypt
  allowed by `jobId` or by `planId` with `purpose` `credentials`) and the `${aws:PrincipalTag/seifert:plan}`
  variable in KMS; the `target-roles` slot role trust (account roots as principals with `aws:PrincipalArn`
  patterns, the deny of Seifert's roles); the Identity Center portal's `GetRoleCredentials` answer the CLI reads.
  The AWS provider side of the slot mechanism was verified offline (`scripts/verify-imds-slots.mjs`).
- Later: opt-in pasting of lent credentials into the dashboard per stack (drop codes are built, S10).
- Later (S10): a Playwright-style browser test of the SPA; S10 tests its view-model and the BFF without a DOM (one
  manual headless Chrome pass was made, JOURNAL.md 2026-12-25).
- Later: renewing an armed plan's lent credentials (an armed plan takes none today); disarming.
- Later: `role_arn` / `source_profile` profiles and static session keys with an explicit expiry in the CLI's
  credential chain (refused today; `aws configure export-credentials --format env` is the way around).
- Later: assume mode slots and caller-identity checks on the standalone platform (its runner has no STS endpoint).
- Later: read slots filled by the requester for plans in sensitive accounts (plans use `planRoleArn` or
  `planAccess` today).
