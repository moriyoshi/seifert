mock_provider "aws" {}
variables {
  function_arn = "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-reviewer"
}
run "invokes_the_function_and_its_qualifiers_only" {
  command = apply
  assert {
    condition     = jsondecode(output.policies.invoke.primary).Statement[0].Action == ["lambda:InvokeFunction"]
    error_message = "invoke allows lambda:InvokeFunction only."
  }
  assert {
    condition     = jsondecode(output.policies.invoke.primary).Statement[0].Resource == ["arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-reviewer", "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-reviewer:*"]
    error_message = "An unqualified ARN covers the function and its qualifiers, nothing else."
  }
  assert {
    condition     = length(jsondecode(output.policies.invoke.primary).Statement) == 1
    error_message = "Without a key secret, invoke reads no secret."
  }
}
run "a_qualified_arn_names_one_alias" {
  command = apply
  variables {
    function_arn = "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-reviewer:live"
  }
  assert {
    condition     = jsondecode(output.policies.invoke.primary).Statement[0].Resource == ["arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-reviewer:live"]
    error_message = "A qualified ARN covers that qualifier only."
  }
}
run "reads_the_hmac_key_with_auth_hmac" {
  command = apply
  variables {
    key_secret_arn = "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:reviewer-key-AbCdEf"
  }
  assert {
    condition     = jsondecode(output.policies.invoke.primary).Statement[1].Action == ["secretsmanager:GetSecretValue"] && jsondecode(output.policies.invoke.primary).Statement[1].Resource == var.key_secret_arn
    error_message = "With a key secret, invoke also reads that one secret."
  }
}
run "refuses_what_is_not_a_function_arn" {
  command = plan
  variables {
    function_arn = "arn:aws:lambda:ap-northeast-1:111111111111:layer:x"
  }
  expect_failures = [var.function_arn]
}
run "hosts_a_reference_reviewer_with_its_own_verdict_key" {
  command = apply
  variables {
    function_arn = null
    hosted = {
      function_name      = "seifert-example-reviewer-planreview"
      backend            = "anthropic"
      api_key_secret_arn = "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:anthropic-AbCdEf"
    }
  }
  override_data {
    target = data.aws_region.current
    values = { region = "ap-northeast-1" }
  }
  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "111111111111" }
  }
  override_data {
    target = data.aws_partition.current
    values = { partition = "aws" }
  }
  override_data {
    target = data.aws_kms_public_key.verdict[0]
    values = { public_key = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEf83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEXH8UTNG72bfocs3+257rn0s2ldbqkLJK2KRiMohYjlrQ==" }
  }
  override_resource {
    target = aws_kms_key.verdict[0]
    values = { arn = "arn:aws:kms:ap-northeast-1:111111111111:key/1234abcd-12ab-42cd-92ef-1234567890ab", key_id = "1234abcd-12ab-42cd-92ef-1234567890ab" }
  }
  assert {
    condition     = output.function_arn == "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-example-reviewer-planreview"
    error_message = "The hosted function's ARN is computed from its name."
  }
  assert {
    condition     = jsondecode(output.policies.invoke.primary).Statement[0].Resource == ["arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-example-reviewer-planreview", "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-example-reviewer-planreview:*"]
    error_message = "Steps may invoke the hosted function only."
  }
  assert {
    condition     = output.verdict_jwks.keys[0].kty == "EC" && output.verdict_jwks.keys[0].x == "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU" && output.verdict_jwks.keys[0].y == "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0"
    error_message = "The verdict JWKS is the KMS key's public half."
  }
  assert {
    condition     = jsondecode(output.function_policy).Statement[0].Action == ["kms:Sign", "kms:GetPublicKey"] && jsondecode(output.function_policy).Statement[0].Resource == "arn:aws:kms:ap-northeast-1:111111111111:key/1234abcd-12ab-42cd-92ef-1234567890ab"
    error_message = "The function signs with its own verdict key only."
  }
  assert {
    condition     = jsondecode(output.function_policy).Statement[1].Resource == "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:anthropic-AbCdEf" && length(jsondecode(output.function_policy).Statement) == 2
    error_message = "The function reads the API key's secret and nothing else."
  }
}
run "refuses_the_test_only_backend" {
  command = plan
  variables {
    function_arn = null
    hosted       = { function_name = "x-reviewer-y", backend = "claude-cli" }
  }
  expect_failures = [var.hosted]
}
