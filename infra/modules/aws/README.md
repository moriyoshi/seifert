# AWS modules

The forked modules come from errtraq's `infra/modules/aws` at commit `49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1`
(see [THIRD_PARTY_NOTICES.md](../../../THIRD_PARTY_NOTICES.md)); each of their `.tf` and `.tftest.hcl` files names its
source path. The rest are Seifert's own. `seifert infra generate` composes the generated root from the adapters'
descriptors (the aws platform, S6c); `target-roles` is installed by the operator in each target account.

| Module | Origin | Use |
|---|---|---|
| `lambda-app` | errtraq, adapted in S6c | The aws platform: the api, steps and dashboard functions (`<name>-<id>`, ZIPs from `seifert build`), one role per function with its derived policies, the compiled stack registry as the content-addressed object `registry/<sha256>.json` in the blob bucket (each function may read exactly its version), and the api function behind `api-gateway`. The runner is not a function here; the runner's job role, shared by the executors, comes from `runner-job-role` (S9). The dashboard function behind an existing ALB listener through `alb-lambda-target` (S10, `dashboard_alb`). The steps function gets the HTTP API's endpoint as `SEIFERT_API_URL` for managed reviewers' callbacks (S11a) |
| `api-gateway` | Seifert (S6c) | An HTTP API with one `$default` route to the api function (payload 2.0), throttled, access logs without headers |
| `step-functions` | Seifert (S6c) | The `orchestrator-sfn` state machine `<name>-jobs` (the definition the descriptor renders, the steps function by name), its execution role (invoke steps, the executors' `run` policies, `ecs:StopTask`, `ecs:DescribeTasks`, the `.sync` EventBridge rule), error-level logs, and the `start`, `signal`, `stop` policies |
| `ecs-runner` | Seifert (S6) | The `executor-ecs` cluster and Fargate task definition (read-only root, writable `/tmp`, no init process: the runner is PID 1, `stopTimeout` 120 s), the execution and task roles (the task role, `base_role_arn`, may only assume the deployment's job role `<name>-runner-job`), HTTPS-only egress (narrowable to CIDRs and prefix lists), `states_run_task` for the state machine |
| `lambda-runner` | Seifert (S9) | The `executor-lambda` function `<name>-runner` (the runner image from ECR, timeout `maxTimeoutSec` + 60 s at most 900, the configured `/tmp`, private subnets, HTTPS-only egress, no asynchronous retries), its log group and its role (`base_role_arn`: logs, network interfaces, assuming the job role), `states_run_task` (the `lambda:invoke` arguments) |
| `runner-job-role` | Seifert (S9) | The runner's job role `<name>-runner-job`, shared by the executors: trusts their base roles only, with exactly the three session tags (non-empty, none transitive), holds the runner role's derived policies and may assume `/seifert/<name>/` roles with its own session tags and a SourceIdentity. Called by `lambda-app` |
| `target-roles` | Seifert (S6c) | Per target account: the plan and target roles at `/seifert/<deployment>/`, trusting only the deployment's runner job role with the three session tags and a SourceIdentity, optionally per stack; the credential slot roles (S8) at `/seifert-slots/<deployment>/`, trusting only the given human principals with a SourceIdentity and the session tags, and denying every Seifert role |
| `dynamodb` | errtraq, rewritten in S4 | Seifert's single table (no GSI, `ttlEpoch` TTL) and the `store-dynamodb` policies |
| `s3` | errtraq, rewritten in S4 | The blob bucket: `plans/` and `jobs/`, versioning, noncurrent versions expiring per prefix (`blob-s3`'s `noncurrentVersionRetentionDays`), the runner's scoped `job-read` and `job-write` |
| `kms-vault` | Seifert (S6) | The vault's symmetric and `HMAC_256` keys; the key policies deny decrypting outside the caller's own `seifert:job` (or, for lent credentials, its own `seifert:plan`, S8), and name the runner job role (`runner_role_suffixes`) as the only one that may decrypt and MAC |
| `kms-signing-key` | errtraq | The `signer-aws-kms` key, unchanged |
| `github-app-secret` | Seifert (S5) | The GitHub App key secret and the `resolve` and `mint` policies |
| `s3-source` | Seifert (S5) | Policies over the operator's versioned buckets; the runner's `fetch` is scoped to `<prefix><seifert:stack tag>/` |
| `private-network` | errtraq | An optional VPC for the runner and the control plane |
| `reviewer-lambda` | Seifert (S11a) | The `invoke` policy for a managed reviewer function: `lambda:InvokeFunction` on that function (and its qualifiers when the ARN names none) only, and with `auth: hmac` `secretsmanager:GetSecretValue` on the shared key's secret; the function is the operator's |
| `reviewer-http` | Seifert (S11a) | The `invoke` policy for a managed reviewer endpoint: `secretsmanager:GetSecretValue` on the HMAC key's secret only; the secret and the endpoint are the operator's |
| `alb-lambda-target` | errtraq, adapted in S10 | The dashboard function behind an existing HTTPS listener: a Lambda target group, the invoke permission, and the sign-in rules (`/api/*` deny, catch-all authenticate) or one forward-only rule (Verified Access in front); `session_timeout` bounds the ALB session. Called by `lambda-app` |

`output-shapes.json` records the forked modules' output types. Generic contracts: every resource honours
`protection` (`production` refuses destroying protected resources, `disposable` permits teardown); policy outputs are
JSON documents under `policies.<capability>.<purpose>`; no module creates credentials.

Modules carry mock-provider `terraform test` suites under `tests/` (`github-app-secret` only `terraform validate`).
S11a ran `reviewer-lambda`, `reviewer-http`, `step-functions` and `lambda-app` with hashicorp/aws v6.75.0 and
Terraform 1.15.8.
Run them on a copy of the whole `infra/modules/aws` directory (nested modules use `../<module>`) with
`terraform init -backend=false && terraform test` and `TF_PLUGIN_CACHE_DIR` under `.agents-workspace/tmp`; no
`.terraform` directory or lock file is committed. S6c ran them with hashicorp/aws v6.75.0 and Terraform 1.15.8.
