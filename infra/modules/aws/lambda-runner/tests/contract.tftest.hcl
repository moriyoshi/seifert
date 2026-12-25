mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-northeast-1:111111111111:log-group:/seifert/example/runner-lambda" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/example-runner-fn-0001" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:111111111111:function:example-runner" }
  }
}
variables {
  name       = "example"
  tags       = { app = "seifert" }
  vpc_id     = "vpc-0123456789abcdef0"
  subnet_ids = ["subnet-0123456789abcdef0"]
  image      = "111111111111.dkr.ecr.ap-northeast-1.amazonaws.com/seifert-runner@sha256:0000000000000000000000000000000000000000000000000000000000000000"
}
run "function" {
  command = apply
  variables {
    timeout_sec            = 660
    ephemeral_storage_mib  = 8192
    environment            = { SEIFERT_REGION = "ap-northeast-1" }
    states_invoke_template = "{\"FunctionName\":\"@@SEIFERT_LAMBDA_FUNCTION_ARN@@\",\"InvocationType\":\"RequestResponse\",\"Payload\":{\"jobId\":\"{% $states.input.run.jobId %}\"}}"
  }
  assert {
    condition     = aws_lambda_function.this.function_name == "example-runner" && aws_lambda_function.this.package_type == "Image" && aws_lambda_function.this.timeout == 660 && aws_lambda_function.this.memory_size == 2048 && one(aws_lambda_function.this.ephemeral_storage).size == 8192 && aws_lambda_function.this.architectures == tolist(["x86_64"])
    error_message = "A container image function with the configured timeout, memory and /tmp."
  }
  assert {
    condition     = one(aws_lambda_function.this.environment).variables == tomap({ SEIFERT_REGION = "ap-northeast-1", SEIFERT_JOB_ROLE_ARN = "arn:aws:iam::111111111111:role/example-runner-job" }) && one(aws_lambda_function.this.logging_config).log_group == "/seifert/example/runner-lambda" && aws_cloudwatch_log_group.this.skip_destroy
    error_message = "Static settings and the job role by name; logs to the module's log group, kept in production."
  }
  assert {
    condition     = one(aws_lambda_function.this.vpc_config).subnet_ids == toset(["subnet-0123456789abcdef0"]) && one(aws_lambda_function.this.vpc_config).security_group_ids == toset([aws_security_group.this.id]) && aws_vpc_security_group_egress_rule.https["0.0.0.0/0"].from_port == 443 && aws_vpc_security_group_egress_rule.https["0.0.0.0/0"].to_port == 443 && length(aws_vpc_security_group_egress_rule.prefix_lists) == 0
    error_message = "In the private subnets with HTTPS egress only."
  }
  assert {
    condition     = aws_lambda_function_event_invoke_config.this.maximum_retry_attempts == 0 && aws_lambda_function_event_invoke_config.this.maximum_event_age_in_seconds == 60
    error_message = "No asynchronous retries."
  }
  assert {
    condition     = [for s in jsondecode(aws_iam_role_policy.base.policy).Statement : s.Sid] == ["WriteLogs", "NetworkInterfaces", "AssumeJobRole"] && one([for s in jsondecode(aws_iam_role_policy.base.policy).Statement : s if s.Sid == "AssumeJobRole"]) == { Sid = "AssumeJobRole", Effect = "Allow", Action = ["sts:AssumeRole", "sts:TagSession"], Resource = "arn:aws:iam::111111111111:role/example-runner-job" } && one([for s in jsondecode(aws_iam_role_policy.base.policy).Statement : s.Resource if s.Sid == "WriteLogs"]) == "${aws_cloudwatch_log_group.this.arn}:*"
    error_message = "The base role writes its logs, attaches to the VPC and may assume only the job role."
  }
  assert {
    condition     = jsondecode(aws_iam_role.base.assume_role_policy).Statement[0].Principal.Service == "lambda.amazonaws.com" && jsondecode(aws_iam_role.base.assume_role_policy).Statement[0].Condition.ArnLike["aws:SourceArn"] == "arn:aws:lambda:ap-northeast-1:111111111111:function:example-runner"
    error_message = "Only the runner function assumes the base role."
  }
  assert {
    condition     = jsondecode(output.policies.run.primary).Statement == [{ Sid = "InvokeRunner", Effect = "Allow", Action = ["lambda:InvokeFunction"], Resource = [aws_lambda_function.this.arn, "${aws_lambda_function.this.arn}:*"] }] && toset(keys(output.policies)) == toset(["run"])
    error_message = "run: invoke the runner function only."
  }
  assert {
    condition     = output.states_run_task == { FunctionName = aws_lambda_function.this.arn, InvocationType = "RequestResponse", Payload = { jobId = "{% $states.input.run.jobId %}" } } && jsondecode(output.run_task_settings) == { functionName = aws_lambda_function.this.arn } && output.base_role_arn == aws_iam_role.base.arn
    error_message = "The placeholder is replaced with the function's ARN; the adapter's settings."
  }
}
run "disposable_with_narrowed_egress" {
  command = apply
  variables {
    protection             = "disposable"
    egress_cidr_blocks     = []
    egress_prefix_list_ids = ["pl-0123456789abcdef0"]
    reserved_concurrency   = 4
    architecture           = "arm64"
  }
  assert {
    condition     = !aws_cloudwatch_log_group.this.skip_destroy && length(aws_vpc_security_group_egress_rule.https) == 0 && aws_vpc_security_group_egress_rule.prefix_lists["pl-0123456789abcdef0"].from_port == 443 && aws_lambda_function.this.reserved_concurrent_executions == 4 && aws_lambda_function.this.architectures == tolist(["arm64"])
    error_message = "Disposable logs go with the module; egress narrowed to the prefix list; reserved concurrency."
  }
}
run "reject_image_outside_ecr" {
  command = plan
  variables {
    image = "registry.example.com/seifert-runner@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  }
  expect_failures = [var.image]
}
run "reject_unpinned_image" {
  command = plan
  variables {
    image = "111111111111.dkr.ecr.ap-northeast-1.amazonaws.com/seifert-runner:latest"
  }
  expect_failures = [var.image]
}
run "reject_timeout_over_lambda_cap" {
  command = plan
  variables {
    timeout_sec = 901
  }
  expect_failures = [var.timeout_sec]
}
run "reject_job_values_in_static_environment" {
  command = plan
  variables {
    environment = { SEIFERT_JOB_ID = "fixed" }
  }
  expect_failures = [var.environment]
}
run "reject_small_tmp" {
  command = plan
  variables {
    ephemeral_storage_mib = 512
  }
  expect_failures = [var.ephemeral_storage_mib]
}
