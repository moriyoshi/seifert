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
    defaults = { arn = "arn:aws:logs:ap-northeast-1:111111111111:log-group:/seifert/example/jobs" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/example-jobs-1" }
  }
  mock_resource "aws_sfn_state_machine" {
    defaults = { arn = "arn:aws:states:ap-northeast-1:111111111111:stateMachine:example-jobs" }
  }
}
variables {
  name                = "example"
  steps_function_name = "example-steps"
  definition = {
    QueryLanguage = "JSONata"
    StartAt       = "Init"
    States        = { Init = { Type = "Pass", Output = "{% {'jobId': $states.input.jobId} %}", End = true } }
  }
  run_policies = ["{\"Version\":\"2012-10-17\",\"Statement\":[]}"]
}
run "state_machine_and_role" {
  command = apply
  assert {
    condition     = aws_sfn_state_machine.this.name == "example-jobs" && aws_sfn_state_machine.this.type == "STANDARD" && jsondecode(aws_sfn_state_machine.this.definition).States.Init.Output == "{% {'jobId': $states.input.jobId} %}"
    error_message = "A Standard state machine with the descriptor's definition, JSONata kept."
  }
  assert {
    condition     = one(aws_sfn_state_machine.this.logging_configuration).level == "ERROR" && !one(aws_sfn_state_machine.this.logging_configuration).include_execution_data
    error_message = "Errors only, no execution data in the logs."
  }
  assert {
    condition     = jsondecode(aws_iam_role.execution.assume_role_policy).Statement[0].Principal.Service == "states.amazonaws.com" && jsondecode(aws_iam_role.execution.assume_role_policy).Statement[0].Condition.ArnLike["aws:SourceArn"] == "arn:aws:states:ap-northeast-1:111111111111:stateMachine:example-jobs"
    error_message = "Only this state machine assumes the execution role."
  }
  assert {
    condition     = one([for s in jsondecode(aws_iam_role_policy.workflow.policy).Statement : s.Resource if s.Sid == "InvokeSteps"]) == ["arn:aws:lambda:ap-northeast-1:111111111111:function:example-steps", "arn:aws:lambda:ap-northeast-1:111111111111:function:example-steps:*"]
    error_message = "The execution role invokes only the steps function."
  }
  assert {
    condition     = one([for s in jsondecode(aws_iam_role_policy.workflow.policy).Statement : s.Resource if s.Sid == "SyncEcsEvents"]) == "arn:aws:events:ap-northeast-1:111111111111:rule/StepFunctionsGetEventsForECSTaskRule" && one([for s in jsondecode(aws_iam_role_policy.workflow.policy).Statement : s.Action if s.Sid == "SyncEcsTasks"]) == ["ecs:StopTask", "ecs:DescribeTasks"]
    error_message = "The .sync integration's permissions."
  }
  assert {
    condition     = length(aws_iam_role_policy.run) == 1 && toset(keys(output.policies)) == toset(["start", "signal", "stop"])
    error_message = "The executors' run policies are attached; the output shapes match the descriptor."
  }
  assert {
    condition     = jsondecode(output.policies.stop.primary).Statement[0].Resource == "arn:aws:states:ap-northeast-1:111111111111:execution:example-jobs:*" && jsondecode(output.policies.start.primary).Statement[0].Resource == aws_sfn_state_machine.this.arn
    error_message = "start names the state machine, stop its executions."
  }
}
run "reject_a_definition_that_is_not_jsonata" {
  command = plan
  variables {
    definition = { StartAt = "Init", States = {} }
  }
  expect_failures = [var.definition]
}
run "reject_a_bad_function_name" {
  command = plan
  variables {
    steps_function_name = "arn:aws:lambda:x"
  }
  expect_failures = [var.steps_function_name]
}
