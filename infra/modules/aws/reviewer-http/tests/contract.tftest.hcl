mock_provider "aws" {}
variables {
  key_secret_arn = "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:seifert-reviewer-key-AbCdEf"
}
run "reads_the_key_secret_only" {
  command = apply
  assert {
    condition     = jsondecode(output.policies.invoke.primary).Statement[0].Action == ["secretsmanager:GetSecretValue"] && jsondecode(output.policies.invoke.primary).Statement[0].Resource == var.key_secret_arn
    error_message = "invoke is GetSecretValue on the key's secret only."
  }
}
run "refuses_what_is_not_a_secret_arn" {
  command = plan
  variables {
    key_secret_arn = "seifert-reviewer-key"
  }
  expect_failures = [var.key_secret_arn]
}
