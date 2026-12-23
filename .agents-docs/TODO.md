# TODO

- S7/S11: the Notifier (S7) and Reviewer (S11) port interfaces and their contract suites. Store (S4), Source (S5),
  Vault, Blob, Executor and Orchestrator (S6a) are done.
- S6c: the audit export bucket with Object Lock, with the exporter that writes it (the audit records exist in the
  store since S4).
- S6c: `executor-local-docker` (not built in S6a) against `runExecutorContract`, opt-in, skipping without docker.
- S6c: pass the runner role to `kms-vault`'s `decrypt_role_arns` and `mac_role_arns` by name, not by output
  (`ecs-runner` takes the vault's policies as inputs, so an output reference would be a module cycle); check with real
  KMS that `${aws:PrincipalTag/seifert:job}` works in the key policy's deny conditions.
- S6c: `ecs-runner` inputs from the deployment: the image from `seifert build` (pinned by digest), the private
  subnets from `private-network` outputs, static `SEIFERT_*` settings; the AWS platform must not build a Lambda for
  the `runner` role (the descriptor hands the runner's grants to the task role).
- S6c: adapt `infra/modules/aws/lambda-app` to Seifert (drop `queue_triggers`, `cron_triggers`,
  `bootstrap_secret_name`, `ingest_public_url`, `release_public_url`, `auth_config`, `issuer_config`, the UI
  shell inputs and the `ERRTRAQ_*` environment names) and write the `step-functions`, `codebuild-runner`,
  `lambda-runner`, `api-gateway`, `verified-access` and `target-roles` modules.
- Later: multipart uploads in `blob-s3` for objects over one `PutObject` (`maxObjectBytes`, 256 MiB by default);
  KMS throttling (`ThrottlingException`) is not in `aws-signing`'s retry codes for `kms` and `ecs`.
- S8: the vault context requires `jobId` (the runner's decrypt is scoped by it), but credential records are per plan
  (`CRED#<planId>#<slot>`) and may be supplied before the apply job exists; decide the credentials context then.
- S6: the deployed runtime (errtraq's `constructDeployedStack`), not forked in S0.
- S6c: validate a generated root with `terraform validate` once the platform composes the adapters and modules.
- S6: decide whether `static-site` is needed at all (the dashboard Lambda serves its own assets).
- S6: deliver `issuers` and `proxyAuth` to the api and dashboard functions as environment values (resolving
  `signerPublicJwks()` and config references), with errtraq's size budget check (`authSettingsIssues`).
- S6: refuse an `api` role without `issuers` and a `dashboard` role without `proxyAuth` at validation, once roles
  are wired to entry points (the authenticators already refuse to start without them).
- S6/S10: check the `aws-verified-access` preset against the AWS documentation and a real Verified Access instance:
  the header name, ES384 with raw `r||s` signatures, the key URL, whether `signer` is the instance ARN or ID,
  where `exp` sits, the payload's claim layout and lifetime (see the S2 journal entry).
- S7: separation of duties by `canonicalId`, obligation eligibility through `conditionsMatch`, quorum by `actor`
  (`unknown` never counts).
- S10: the directory resolver for groups (Google Directory, Okta, Entra Graph), plugged in before grants and
  actors are matched in `http/auth.ts`; recent-authentication checks for approve, reject, unlock and cancel.
- Later: minting Seifert tokens (the token issuer for machine clients); the claim set is fixed in
  `seifertTokenClaimsSchema`.
- S8: the multi-slot credential mechanism. Chosen (2026-12-23), pending verification: per-slot loopback IMDS endpoints
  selected by named profiles (ARCHITECTURE.md, "Runner"). Verify against the real AWS provider first: a profile's
  `ec2_metadata_service_endpoint` is honoured, `skip_metadata_api_check` and a missing profile fail closed. Until
  then the runner refuses stacks with more than one slot (`stack.credentials.slots`). Also compare the provider's
  own `ec2_metadata_service_endpoint` argument.
- S6: call `parseStackRegistry` with the deployment's executors and the runner image's Terraform version when the
  CLI compiles the registry, and deliver it (content-addressed S3 object).
- S7: approval evaluation instead of the S4 rule "the plan job is ARMED" in `Scheduler.submit`; decision records
  linked across plans for carry-over (records are append-only, so links are new records).
- S8: delete a plan's credential records on staleness, completion, rejection and cancellation (the scheduler has
  `TODO(S8)` where the slot IDs are needed); armed applies waiting for the lease until their credentials' deadline.
- S10: secondary indexes for cross-stack listings (my queue, jobs by principal), if the dashboard needs them.
- S6: the runner image: pin both base images by digest and the terraform 1.15.8 checksums in
  `images/runner/Dockerfile`, generate the provider sets and their lock files (`terraform providers lock
  -platform=linux_amd64 -platform=linux_arm64`) from the union of the stacks' allow-lists, build it, and run it with
  a read-only root and a writable `/tmp`.
- S6c: the runner's egress allow-list for sources (`api.github.com`, `codeload.github.com` or the GHES host, the S3
  endpoints), and the `github-app-secret` and `s3-source` modules in the generated root (both pass `terraform
  validate` since S6a; no `terraform test` suites).
- S6: scope the S3 source's runner `fetch` policy to the job's stack (`seifert:stack` session tag), which needs a key
  convention carrying the stack name.
- Later (decided 2026-12-23): generators as a separate executor run with no cloud credentials beyond writing its own
  artifact prefix; the plan job takes the generated root checked by its digest. Package errtraq (its packages and
  `errtraq build` output) then. Until then the CLI passes `generators: {}` to `parseStackRegistry` (S6).
- S7: the runner fingerprints every obligation scope it is given; dropping obligations that match nothing is the
  evaluator's job.
- S9: the Lambda runtime API loop for the runner image as a Lambda container.
- Later: recover locals in the source scan, so `config-graph` need not treat each module's locals as one opaque node.
- Later: follow provider configurations in `config-graph` (plan JSON `configuration.provider_config` and each
  resource's `provider_config_key`); today the exclusion verification round catches a dependency missed that way.
- S6c: the platforms compose S6b: the api role's `createApiApp` (authenticator, scheduler with `sources`, registry,
  `orchestrator-sfn` or `orchestrator-inprocess`), the steps role's `handleStepEvent` over `JobWorkflow` (store,
  scheduler, registry, sources with their App key for `mint`, `vault-kms` encrypt, executors' `find`, `status`,
  `cancel`), the deployed runtime forms of `vault-kms`, `blob-s3`, `executor-ecs` (`SEIFERT_ECS_RUNNER`) and
  `orchestrator-sfn` (`SEIFERT_STATE_MACHINE_ARN`); the CLI's API client over `http/api-schema.ts`.
- S6c: the `step-functions` module: a Standard state machine with `stateMachineDefinition` (the `steps` function's
  ARN, `toStatesParameters(runTaskRequest(<ecs-runner run_task_settings>, STATE_MACHINE_RUN))`), its log group,
  and its execution role (`lambda:InvokeFunction` on steps; the executors' `run` policies; `ecs:StopTask`,
  `ecs:DescribeTasks`; `events:PutTargets`, `PutRule`, `DescribeRule` on `StepFunctionsGetEventsForECSTaskRule`); its
  `start`, `signal`, `stop` policies. Check against real Step Functions that `ecs:runTask.sync` accepts
  `ClientToken`, `Tags` and `StartedBy` as rendered, that JSONata `TimeoutSeconds` from the state works, and what
  Step Functions does to the task on `States.Timeout` and on StopExecution (documentation only so far).
- S6c: the runner's task definition settings from the generated root: `SEIFERT_REGION`, `SEIFERT_STORE_TABLE`,
  `SEIFERT_BLOB_BUCKET`, `SEIFERT_VAULT_KEY_ID`, `SEIFERT_VAULT_MAC_KEY_ID`, `SEIFERT_SOURCES` (each `sources`
  selection's adapter and config); the job role's `sts:AssumeRole`, `sts:TagSession`, `sts:SetSourceIdentity` on the
  registry's plan and target roles, and `target-roles`' trust of the job role with the tags and a SourceIdentity.
- S6c: refuse an ECS stack whose `backstopMargin` is below the exit grace (60 s), ECS's `stopTimeout` (120 s) and
  Finalize's checks, at `stacks.<name>.backstopMargin`; expose the deployment-wide default margin
  (`SchedulerOptions.backstopMarginMs`) in the deployment config; refuse a deployment whose executors
  `stateMachineIssues` refuses (Lambda and CodeBuild until S9) at `executors.<key>`.
- S6c: the standalone runner's backends (`store-sqlite`, `blob-fs`, `vault-local`) in `packages/runner/src/main.ts`
  for `executor-local-docker`, which has no STS job role.
- S7: the approval gate as `waitForTaskToken` stages (`gateWait`, `Orchestrator.resume`); until then the API refuses
  stacks with an `approval` policy (`stacks.<name>.approval`) and the placeholder gate arms plans of stacks without
  one; the obligations the runner fingerprints (`obligations: []` in `wiring.ts`).
- S8: applies of stacks with credential slots (refused at `stacks.<name>.credentials.slots` by the API until then).
- S6c: required job tags (the pre-init check in `job.ts`); reading the lock of backends other than `s3` in the
  force-unlock job (it fails, naming `unlock.lockId`).
- Later: `states` and `ecs` throttling codes in `aws-signing`'s retries (Step Functions `ThrottlingException`).
