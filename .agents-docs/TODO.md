# TODO

- S4/S6 (moved from S1, which was scoped to pure domain logic): the Store, Orchestrator, Executor, Source, Blob, Vault,
  Notifier and Reviewer port interfaces in `packages/core/src/ports.ts`, and their contract suites in
  `packages/testing`.
- S4/S6: the `Vault` port's `fingerprintKey`, `vault-kms` over a KMS `HMAC_256` key (`GenerateMac`), `vault-local`
  over a WebCrypto key, a requirement row `vault runner mac` and the key in the vault HCL module.
- S4: replace `infra/modules/aws/dynamodb`'s errtraq schema (`indexes.json`, the `META|schema` item, the store
  and KV table names) and `s3`'s errtraq prefixes and lifecycle rules with Seifert's.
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
- S4: align `STACK_NAME` (grant `stacks` entries, `core/authorization.ts`) with the stack registry's name rule.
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
- S4: refuse more than one credential slot in registry validation too, validate job `variables` against the stack's
  declared ones, and check `terraform.version` is a valid constraint the image's Terraform satisfies.
- S6: wire the runner's entry point (`packages/runner/src/main.ts`): job loading, the `Store`, `Source`, `Blob` and
  `Vault` ports behind the runner's local interfaces (`packages/runner/src/ports.ts`), the plan and target role
  sessions (`SourceIdentity`, session tags) as the credential provider, and the image's `SEIFERT_*` settings.
- S6: the pre-init checks that need AWS or the store: caller identity in the stack's account and region,
  `NEEDS_ATTENTION`, required job tags.
- S6: the runner image: pin both base images by digest and the terraform 1.15.8 checksums in
  `images/runner/Dockerfile`, generate the provider sets and their lock files (`terraform providers lock
  -platform=linux_amd64 -platform=linux_arm64`) from the union of the stacks' allow-lists, build it, and run it with
  a read-only root and a writable `/tmp`.
- S4/S6: the force-unlock job must find the lock ID in the backend when the runner could not parse one from the
  output (a killed Terraform usually prints none).
- S5: pass the GitHub installation token to the runner's scanner as a known secret (`RunnerContext.knownSecrets`);
  run generators before the pre-init checks (`TODO(S5)` in `packages/runner/src/job.ts`).
- S7: the runner fingerprints every obligation scope it is given; dropping obligations that match nothing is the
  evaluator's job.
- S9: the Lambda runtime API loop for the runner image as a Lambda container.
- Later: recover locals in the source scan, so `config-graph` need not treat each module's locals as one opaque node.
- Later: follow provider configurations in `config-graph` (plan JSON `configuration.provider_config` and each
  resource's `provider_config_key`); today the exclusion verification round catches a dependency missed that way.
