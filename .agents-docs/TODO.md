# TODO

- S4/S6 (moved from S1, which was scoped to pure domain logic): the Store, Orchestrator, Executor, Source, Blob, Vault,
  Notifier and Reviewer port interfaces in `packages/core/src/ports.ts`, and their contract suites in
  `packages/testing`.
- S3: source scan of the stack's `.tf` / `.tf.json` files for `removed` blocks with provisioners, fed to
  `analyzeProvisioners` as `removedBlockScan`; until then every delete of an unconfigured resource is refused.
- S3: optionally recover provisioner `when` and locals from the same scan to make exclusion less conservative.
- S3: change windows in the preconditions schema and merge.
- S3: the runner computes change-set and per-obligation fingerprints with the vault's fingerprint key
  (`FingerprintKey` in `core/plan-analysis.ts`).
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
