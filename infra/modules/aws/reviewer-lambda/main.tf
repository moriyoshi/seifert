# The `reviewer-lambda` adapter (ARCHITECTURE.md, "Managed reviewers (S11a)"): the `invoke` policy
# for the roles that call a managed reviewer function (the requirement row `reviewer steps invoke`).
# `lambda:InvokeFunction` on that function only: on the named qualifier when the ARN has one, else
# on the function and its versions and aliases (Seifert invokes it asynchronously). With
# `auth: hmac`, `secretsmanager:GetSecretValue` on the shared key's secret too. The function itself
# is the operator's.
locals {
  qualified = length(split(":", var.function_arn)) == 8
  resources = local.qualified ? [var.function_arn] : [var.function_arn, "${var.function_arn}:*"]
  invoke = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{ Effect = "Allow", Action = ["lambda:InvokeFunction"], Resource = local.resources }],
      var.key_secret_arn == null ? [] : [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = var.key_secret_arn }],
    )
  })
  policies = {
    invoke = { primary = local.invoke }
  }
}
