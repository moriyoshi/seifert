# The `reviewer-http` adapter (ARCHITECTURE.md, "Managed reviewers (S11a)"): the `invoke` policy
# for the roles that call a managed reviewer endpoint (the requirement row `reviewer steps invoke`):
# `secretsmanager:GetSecretValue` on the HMAC key's secret only, so the steps role can sign its
# requests. The secret (base64 of at least 32 random bytes, shared with the endpoint) and the
# endpoint are the operator's; no credential passes through Terraform state.
locals {
  read = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = var.key_secret_arn }]
  })
  policies = {
    invoke = { primary = local.read }
  }
}
