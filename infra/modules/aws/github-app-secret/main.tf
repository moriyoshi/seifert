# The GitHub App's private key for the `source-github-app` adapter (ARCHITECTURE.md, "Sources").
# The module creates the secret only; the operator puts the App's private key PEM into it, so no
# credential passes through Terraform state. `resolve` (api) and `mint` (steps) read it to sign
# App JWTs; the runner gets no access: it fetches with the installation token from the vault.
# `notifier-github-pr` uses the module too, for its own App's key (`secret_suffix`), read by
# `publish` (steps).
resource "aws_secretsmanager_secret" "this" {
  name                    = "${var.name}-${var.secret_suffix}"
  description             = "Seifert ${var.name}: GitHub App private key (PEM)"
  recovery_window_in_days = var.protection == "production" ? 30 : 0
  tags                    = var.tags
}
locals {
  read = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = aws_secretsmanager_secret.this.arn }]
  })
  policies = {
    resolve = { primary = local.read }
    mint    = { primary = local.read }
    publish = { primary = local.read }
  }
}
