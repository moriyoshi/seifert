# TODO

- S1: the Store, Orchestrator, Executor, Source, Blob, Vault, Notifier and Reviewer port interfaces in
  `packages/core/src/ports.ts`, and their contract suites in `packages/testing`.
- S2: the Seifert token claim set and the `seifert` issuer preset (`packages/core/src/seifert-jwt.ts`).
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
- S6: decide whether `static-site` is needed at all (the dashboard is an Oganesson binary).
- S6/S10: how the dashboard, on a different compute than the control plane, fits one platform per deployment.
