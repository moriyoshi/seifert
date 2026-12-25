# TODO

- S11: the Reviewer port interface and its contract suite (Store, Source, Vault, Blob, Executor, Orchestrator,
  Notifier and AuditArchive are done); managed reviewers named in an obligation's `reviewers` (refused until then).
- Later: multipart uploads in `blob-s3` for objects over one `PutObject` (`maxObjectBytes`, 256 MiB by default);
  KMS throttling (`ThrottlingException`) is not in `aws-signing`'s retry codes for `kms` and `ecs`.
- S10: the directory resolver for groups (Google Directory, Okta, Entra Graph), plugged in before grants and
  actors are matched in `http/auth.ts`; recent-authentication checks for approve, reject, unlock and cancel.
- Later: minting Seifert tokens (the token issuer for machine clients); the claim set is fixed in
  `seifertTokenClaimsSchema`.
- S10: secondary indexes for cross-stack listings (my queue, jobs by principal), if the dashboard needs them.
- Later (decided 2026-12-23): generators as a separate executor run with no cloud credentials beyond writing its own
  artifact prefix; the plan job takes the generated root checked by its digest. Package errtraq (its packages and
  `errtraq build` output) then. Until then the CLI passes `generators: {}` to `parseStackRegistry` (S6).
- Later: recover locals in the source scan, so `config-graph` need not treat each module's locals as one opaque node.
- Later: follow provider configurations in `config-graph` (plan JSON `configuration.provider_config` and each
  resource's `provider_config_key`); today the exclusion verification round catches a dependency missed that way.
- Later: `states` and `ecs` throttling codes in `aws-signing`'s retries (Step Functions `ThrottlingException`).

- S10: check the `aws-verified-access` preset against the AWS documentation and a real Verified Access instance (the
  header name, ES384 with raw `r||s` signatures, the key URL, whether `signer` is the instance ARN or ID, where `exp`
  sits, the claim layout and lifetime; see the S2 journal entry), and the `verified-access` module with the dashboard;
  expose the dashboard function (ALB or Verified Access) and drop `static-site` if nothing needs it.
- Not verified (needs AWS, S6 milestone): that Step Functions stops ECS tasks on `States.Timeout` and abort; that
  `ecs:runTask.sync` accepts `ClientToken`, `Tags`, `StartedBy` and JSONata `TimeoutSeconds` as rendered; real KMS
  key policies with `${aws:PrincipalTag/seifert:job}` in deny conditions and the role named by ARN in a condition;
  Fargate accepting the task definition (read-only root, `/tmp` volume, init process, no capabilities); STS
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
- Decision needed (S9): CodeBuild needs a shell in the build image, which the runner image has none of (see
  ARCHITECTURE.md "The CodeBuild executor (S9)" for the options; dropping CodeBuild is one). Until then the state
  machine and the aws platform refuse a CodeBuild executor, and there is no `executor-codebuild` or
  `codebuild-runner`. If it is built: establish its base credential delivery (container endpoint, host IMDS) and
  `StopBuild`'s signal and grace (its `minBackstopMarginSec`).
- Decision needed (S9): on ECS the task role's `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` is readable by configuration
  through `/proc/<pid>/environ` (the runner's and the init process's), and a stack allowed `http` or `external`
  could fetch the base credentials with it. Options: refuse those providers on ECS stacks; hand the URI over as on
  Lambda (needs `initProcessEnabled` off and the runner reaping orphans as PID 1); accept it behind their security
  obligation.
- Not verified (needs AWS, S9): that real Lambda's init keeps the base credentials out of every readable
  `/proc/<pid>/environ` (the runner refuses to start otherwise: if it does, the Lambda executor cannot run); a
  container image function with `process.execve` in the runtime; the `lambda:invoke` Task with JSONata Arguments and
  `TimeoutSeconds` and its error names for a function error; `x-amzn-RequestId` of an `Event` invocation being the
  runtime's `Lambda-Runtime-Aws-Request-Id`; the job role trusting several base roles; VPC attachment with the
  inline ENI policy; Lambda setting the ECR repository policy for the image.
- Later (S9): several executors of the same adapter (the `ecs-runner` and `lambda-runner` resources are named after
  the deployment, so the aws platform takes one of each); `executor-ecs`'s `SEIFERT_ECS_RUNNER` binding is unused at
  run time (the `steps` function reads `SEIFERT_EXECUTORS`) and costs environment budget: drop it with the next ECS
  change.
- Later: separation of duties against the commit and PR authors (the requester is the token's `canonicalId` only).
- Later: `replanOnStale` (refused when `true`): re-plan a plan made stale by another apply with `carryOverFrom` set;
  the steps role would need `orchestrator` `start`.
- S10: withdrawal after the plan is armed ("until the apply starts"); today a decision needs AWAITING_APPROVAL, and an
  armed plan whose approvals expired is refused at apply submission only (not at acquisition).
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
- S10: dashboard drop codes the CLI redeems, and opt-in pasting per stack (`TODO(S10)` in `http/api.ts`); slot
  expiry countdowns in the approval view.
- Later: renewing an armed plan's lent credentials (an armed plan takes none today); disarming.
- Later: `role_arn` / `source_profile` profiles and static session keys with an explicit expiry in the CLI's
  credential chain (refused today; `aws configure export-credentials --format env` is the way around).
- Later: assume mode slots and caller-identity checks on the standalone platform (its runner has no STS endpoint).
- Later: read slots filled by the requester for plans in sensitive accounts (plans use `planRoleArn` or
  `planAccess` today).
