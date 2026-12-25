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
