mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/example-reviewer-planreview" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-northeast-1:111111111111:log-group:/aws/lambda/example-reviewer-planreview" }
  }
}
variables {
  function_name = "example-reviewer-planreview"
  artifact      = "tests/artifact.txt"
  environment   = { SEIFERT_REVIEWER_NAME = "planreview" }
  policy        = "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"kms:Sign\"],\"Resource\":\"arn:aws:kms:ap-northeast-1:111111111111:key/k\"}]}"
}
run "its_own_function_role_and_no_retries" {
  command = apply
  assert {
    condition     = aws_lambda_function.this.function_name == "example-reviewer-planreview" && aws_iam_role.this.name == "example-reviewer-planreview" && aws_lambda_function.this.timeout == 900
    error_message = "The reviewer is its own function and role, with Lambda's longest timeout by default."
  }
  assert {
    condition     = aws_iam_role_policy.reviewer.policy == var.policy && length(aws_iam_role_policy.vpc) == 0 && length(aws_lambda_function.this.vpc_config) == 0
    error_message = "The role holds the reviewer's own policy; no VPC unless subnets are given."
  }
  assert {
    condition     = aws_lambda_function_event_invoke_config.this.maximum_retry_attempts == 0 && aws_lambda_function_event_invoke_config.this.maximum_event_age_in_seconds == 3600
    error_message = "Asynchronous retries are off and an event waits an hour at most."
  }
}
run "joins_a_vpc_when_given_one" {
  command = apply
  variables {
    subnet_ids         = ["subnet-0123456789abcdef0"]
    security_group_ids = ["sg-0123456789abcdef0"]
  }
  assert {
    condition     = length(aws_iam_role_policy.vpc) == 1 && aws_lambda_function.this.vpc_config[0].subnet_ids == toset(["subnet-0123456789abcdef0"])
    error_message = "With subnets the function joins them, with the ENI policy."
  }
}
run "refuses_a_timeout_beyond_lambdas" {
  command = plan
  variables {
    timeout_sec = 3600
  }
  expect_failures = [var.timeout_sec]
}
