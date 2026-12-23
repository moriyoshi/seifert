# TODO

- S6/S7/S11: the Orchestrator, Executor, Blob, Vault (S6), Notifier (S7) and Reviewer (S11) port interfaces and
  their contract suites. Store (S4) and Source (S5, `core/sources.ts`, `testing/source-contract.ts`) are done.
- S6: the `Vault` port's `fingerprintKey` (not needed by the store or scheduler, so not S4), `vault-kms` over a KMS `HMAC_256` key (`GenerateMac`), `vault-local`
  over a WebCrypto key, a requirement row `vault runner mac` and the key in the vault HCL module.
- S6: the `s3` module's runner policies scoped by the `seifert:job` and `seifert:plan` session tags, the `blob-s3`
  adapter, and the audit export bucket with Object Lock (the audit records exist in the store since S4).
- S6: tag the runner's session with `seifert:job` (the `job-write` policy of the `dynamodb` module requires it), and
  decide how the executors pass the job ID; the runner reads its job and writes its `RunnerJournal`.
- S6: adapt `infra/modules/aws/lambda-app` to Seifert (drop `queue_triggers`, `cron_triggers`,
  `bootstrap_secret_name`, `ingest_public_url`, `release_public_url`, `auth_config`, `issuer_config`, the UI
  shell inputs and the `ERRTRAQ_*` environment names) and write the `step-functions`, `ecs-runner`,
  `codebuild-runner`, `lambda-runner`, `api-gateway`, `verified-access`, `github-app-secret`, `target-roles`
  and vault modules.
- S6: the Step Functions state machine's IAM, which requirement rows cannot express yet; replace the
  placeholder `executor` / `orchestrator` `run` row and the scoped `job-write` and `decrypt` conditions.
- S6: the deployed runtime (errtraq's `constructDeployedStack`), not forked in S0.
- S6: validate a generated root with `terraform validate` once real adapters and modules exist.
- S6: decide whether `static-site` is needed at all (the dashboard Lambda serves its own assets).
- S6: deliver `issuers` and `proxyAuth` to the api and dashboard functions as environment values (resolving
  `signerPublicJwks()` and config references), with errtraq's size budget check (`authSettingsIssues`).
- S6: refuse an `api` role without `issuers` and a `dashboard` role without `proxyAuth` at validation, once roles
  are wired to entry points (the authenticators already refuse to start without them).
- S6: call `sourceShaAllowed` when the API accepts an apply; `requireSourceShaClaim` lives in the stack registry.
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
- S6: the orchestrator's WaitForLease loop over `Scheduler.acquire` (it reports `waiting` and `contended` instead of
  sleeping), and `finish` only after the executor has stopped; `markNeedsAttention` for an executor that died
  without a report.
- S7: approval evaluation instead of the S4 rule "the plan job is ARMED" in `Scheduler.submit`; decision records
  linked across plans for carry-over (records are append-only, so links are new records).
- S8: delete a plan's credential records on staleness, completion, rejection and cancellation (the scheduler has
  `TODO(S8)` where the slot IDs are needed); armed applies waiting for the lease until their credentials' deadline.
- S10: secondary indexes for cross-stack listings (my queue, jobs by principal), if the dashboard needs them.
- S6: wire the runner's entry point (`packages/runner/src/main.ts`): job loading, the `Store`, `Source`, `Blob` and
  `Vault` ports behind the runner's local interfaces (`packages/runner/src/ports.ts`), the plan and target role
  sessions (`SourceIdentity`, session tags) as the credential provider, and the image's `SEIFERT_*` settings.
- S6: the pre-init checks that need AWS or the store: caller identity in the stack's account and region,
  `NEEDS_ATTENTION` (the scheduler already keeps applies from starting), required job tags.
- S6: the runner image: pin both base images by digest and the terraform 1.15.8 checksums in
  `images/runner/Dockerfile`, generate the provider sets and their lock files (`terraform providers lock
  -platform=linux_amd64 -platform=linux_arm64`) from the union of the stacks' allow-lists, build it, and run it with
  a read-only root and a writable `/tmp`.
- S6: the force-unlock job (job kind `unlock`, scheduled since S4) must run `terraform force-unlock`, and find the
  lock ID in the backend when the runner could not parse one from the output (a killed Terraform usually prints none).
- S6: wire sources: construct the source adapters per `sources` key in the api (`Scheduler` option `sources`) and
  steps roles; Prepare calls `Source.mint` and stores the token in the vault under the job's encryption context; the
  runner builds `RunnerContext.source` from `Source.fetch` and the decrypted token; pass `registrySourceOptions` and
  the image's generator versions to `parseStackRegistry`; the orchestrator gives an auto job's apply phase its plan
  record's source digest and generator record (the job record has no digest).
- S6: the runner's egress allow-list for sources (`api.github.com`, `codeload.github.com` or the GHES host, the S3
  endpoints), and the `github-app-secret` and `s3-source` modules in the generated root (no `terraform test` suites
  yet: the AWS provider is not cached here).
- S6: scope the S3 source's runner `fetch` policy to the job's stack (`seifert:stack` session tag), which needs a key
  convention carrying the stack name.
- S6 (needs the user's decision): package the errtraq generator in the runner image. Open: errtraq stack files are
  TypeScript that imports errtraq's packages (the image must resolve them without the repository's node_modules), and
  generated roots reference `errtraq build` output (Lambda bundles), which `infra generate` alone does not produce.
  Also decide the generator's isolation (see the S5 journal entry): it executes repository code in the runner's
  container, which can read the runner's own environment through `/proc`.
- S7: the runner fingerprints every obligation scope it is given; dropping obligations that match nothing is the
  evaluator's job.
- S9: the Lambda runtime API loop for the runner image as a Lambda container.
- Later: recover locals in the source scan, so `config-graph` need not treat each module's locals as one opaque node.
- Later: follow provider configurations in `config-graph` (plan JSON `configuration.provider_config` and each
  resource's `provider_config_key`); today the exclusion verification round catches a dependency missed that way.
- S6: expose the S3 module's per-prefix `noncurrent_version_retention_days` and the deployment-wide default
  backstop margin (`SchedulerOptions.backstopMarginMs`) in the deployment config; run the `s3` module's
  `terraform test` (it needs the AWS provider, not cached here).
