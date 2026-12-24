# TODO

- S11: the Reviewer port interface and its contract suite (Store, Source, Vault, Blob, Executor, Orchestrator,
  Notifier and AuditArchive are done); managed reviewers named in an obligation's `reviewers` (refused until then).
- Later: multipart uploads in `blob-s3` for objects over one `PutObject` (`maxObjectBytes`, 256 MiB by default);
  KMS throttling (`ThrottlingException`) is not in `aws-signing`'s retry codes for `kms` and `ecs`.
- S8: the vault context requires `jobId` (the runner's decrypt is scoped by it), but credential records are per plan
  (`CRED#<planId>#<slot>`) and may be supplied before the apply job exists; decide the credentials context then.
- S10: the directory resolver for groups (Google Directory, Okta, Entra Graph), plugged in before grants and
  actors are matched in `http/auth.ts`; recent-authentication checks for approve, reject, unlock and cancel.
- Later: minting Seifert tokens (the token issuer for machine clients); the claim set is fixed in
  `seifertTokenClaimsSchema`.
- S8: the multi-slot credential mechanism. Chosen (2026-12-23), pending verification: per-slot loopback IMDS endpoints
  selected by named profiles (ARCHITECTURE.md, "Runner"). Verify against the real AWS provider first: a profile's
  `ec2_metadata_service_endpoint` is honoured, `skip_metadata_api_check` and a missing profile fail closed. Until
  then the runner refuses stacks with more than one slot (`stack.credentials.slots`). Also compare the provider's
  own `ec2_metadata_service_endpoint` argument.
- S8: delete a plan's credential records on staleness, completion, rejection and cancellation (the scheduler has
  `TODO(S8)` where the slot IDs are needed); armed applies waiting for the lease until their credentials' deadline.
- S10: secondary indexes for cross-stack listings (my queue, jobs by principal), if the dashboard needs them.
- Later (decided 2026-12-23): generators as a separate executor run with no cloud credentials beyond writing its own
  artifact prefix; the plan job takes the generated root checked by its digest. Package errtraq (its packages and
  `errtraq build` output) then. Until then the CLI passes `generators: {}` to `parseStackRegistry` (S6).
- S9: the Lambda runtime API loop for the runner image as a Lambda container.
- Later: recover locals in the source scan, so `config-graph` need not treat each module's locals as one opaque node.
- Later: follow provider configurations in `config-graph` (plan JSON `configuration.provider_config` and each
  resource's `provider_config_key`); today the exclusion verification round catches a dependency missed that way.
- S8: applies of stacks with credential slots (refused at `stacks.<name>.credentials.slots` by the API until then).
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
- S9: the state machine's Lambda and CodeBuild tasks (refused at `executors.<key>` until then); the aws platform takes
  one ECS executor (the job role's fixed name `<deployment>-runner-job`) until per-executor runner roles exist.
- Confirm (S7 defaults, ARCHITECTURE.md "Open questions"): approvals through the API and CLI only, notifications
  outbound only; AI approvals only where an obligation names the reviewer, never alone for a destructive plan; the
  requester for separation of duties is the submitting token's `canonicalId`; no checked-in obligation files; and the
  S7 decision that `workload` principals never count towards an obligation.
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
