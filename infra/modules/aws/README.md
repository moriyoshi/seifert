# AWS modules

These modules are forked from errtraq's `infra/modules/aws` at commit `49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1`
(see [THIRD_PARTY_NOTICES.md](../../../THIRD_PARTY_NOTICES.md)). Each `.tf` and `.tftest.hcl` file names its source
path. They are copied as they were, including their errtraq-specific inputs, and are adapted to Seifert's ports
when the matching slice wires them (TODO(S6)). No generated root references them yet.

| Module | What it is in errtraq | Seifert use (planned) |
|---|---|---|
| `lambda-app` | The function platform: one Lambda per physical function, IAM roles from derived policies, HTTP function URLs, queue and cron triggers, the web UI shell | The control plane's `api` and `orchestrator` functions (S6). Its errtraq inputs (`queue_triggers`, `cron_triggers`, `bootstrap_secret_name`, `ingest_public_url`, `release_public_url`, `auth_config`, `issuer_config`, `ui`, `ui_config`, `ui_shell_template_sha256` and the `ERRTRAQ_*` environment names) are still present |
| `dynamodb` | The active store table and the KV table, with errtraq's thirteen sparse GSIs and a `META\|schema` item | Rewritten in S4: Seifert's single table (no GSI, `ttlEpoch` TTL) with the `read`, `write` and runner `job-write` policies of the `store-dynamodb` adapter |
| `s3` | The blob bucket with errtraq's `envelopes/`, `payloads/`, staging and lifecycle prefixes | Prefixes and lifecycle replaced in S4: `plans/` and `jobs/`, versioning on, noncurrent versions expire per prefix (`plans/` 1 day, `jobs/` 30 days by default); the `blob-s3` adapter and tag-scoped runner policies follow in S6 |
| `kms-signing-key` | An `ECC_NIST_P256` signing key with `public_jwks` and a `sign` policy | The `signer-aws-kms` adapter's module, unchanged |
| `alb-lambda-target` | An operator's ALB in front of Lambda functions, with OIDC or Cognito sign-in | Dashboard exposure behind an ALB (S10) |
| `static-site` | The web UI on S3 and CloudFront | Possibly unused: the dashboard Lambda serves its own assets behind the ALB (S10) |
| `github-app-secret` | (Seifert's own, S5) | The Secrets Manager secret for the GitHub App private key and the `resolve` and `mint` policies of `source-github-app`; no `terraform test` suite yet (the AWS provider is not cached here) |
| `s3-source` | (Seifert's own, S5) | Policies only, over the operator's versioned buckets: `resolve` (`s3:GetBucketVersioning`, `s3:GetObject`, `s3:GetObjectVersion`) and `fetch` (`s3:GetObjectVersion`) of `source-s3` |
| `private-network` | A VPC, subnets and endpoints for functions that need private access | Optional network for the runner and control plane |

`output-shapes.json` records the output types of these modules; the generic contracts that still hold are:

- Every resource honours `protection`: `production` (the default) turns on deletion protection and refuses
  destroying protected resources; `disposable` permits teardown.
- Policy outputs are JSON policy documents under `policies.<capability>.<purpose>`, which the adapters' `infra`
  descriptors reference and the deployment model grants per function.
- The modules create no credentials; secrets are referenced by Secrets Manager ARN.

Each module carries mock-provider `terraform test` suites under `tests/`. Run them with
`terraform init -backend=false && terraform test` in the module directory (provider download needs network).
