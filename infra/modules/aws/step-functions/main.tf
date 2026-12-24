# The job workflow's state machine for the `orchestrator-sfn` adapter (ARCHITECTURE.md, "The job
# workflow, the API and the orchestrators"): a Standard state machine named `<name>-jobs` with the
# definition the adapter's descriptor renders (`stateMachineDefinition`), its log group and its
# execution role.
#
# - The steps function is named, not referenced: the function platform's module takes this
#   module's ARN (the api role starts executions), so the reverse reference would make the two
#   modules depend on each other.
# - The execution role may invoke the steps function, run the executors' runner tasks (their `run`
#   policies: RunTask on the runner's task definition family, PassRole of its two roles to ECS),
#   stop and describe tasks (`ecs:runTask.sync` needs both, and Step Functions can only stop tasks
#   it started), and manage the managed EventBridge rule `.sync` uses
#   (https://docs.aws.amazon.com/step-functions/latest/dg/connect-ecs.html).
# - Logs: errors only and no execution data.
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}
locals {
  partition          = data.aws_partition.current.partition
  account            = data.aws_caller_identity.current.account_id
  region             = data.aws_region.current.region
  state_machine_name = "${var.name}-jobs"
  state_machine_arn  = "arn:${local.partition}:states:${local.region}:${local.account}:stateMachine:${local.state_machine_name}"
  steps_function_arn = "arn:${local.partition}:lambda:${local.region}:${local.account}:function:${var.steps_function_name}"
}
resource "aws_cloudwatch_log_group" "this" {
  name              = "/seifert/${var.name}/jobs"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}
resource "aws_iam_role" "execution" {
  name_prefix = "${substr(var.name, 0, 24)}-jobs-"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Principal = { Service = "states.amazonaws.com" }, Action = "sts:AssumeRole",
    Condition = {
      StringEquals = { "aws:SourceAccount" = local.account }
      ArnLike      = { "aws:SourceArn" = local.state_machine_arn }
    }
  }] })
  tags = var.tags
}
resource "aws_iam_role_policy" "workflow" {
  role = aws_iam_role.execution.id
  name = "workflow"
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    {
      Sid      = "InvokeSteps", Effect = "Allow", Action = ["lambda:InvokeFunction"],
      Resource = [local.steps_function_arn, "${local.steps_function_arn}:*"]
    },
    {
      Sid = "SyncEcsTasks", Effect = "Allow", Action = ["ecs:StopTask", "ecs:DescribeTasks"], Resource = "*"
    },
    {
      Sid      = "SyncEcsEvents", Effect = "Allow", Action = ["events:PutTargets", "events:PutRule", "events:DescribeRule"],
      Resource = "arn:${local.partition}:events:${local.region}:${local.account}:rule/StepFunctionsGetEventsForECSTaskRule"
    },
    {
      # CloudWatch Logs delivery for Step Functions takes these actions on `*`.
      Sid = "LogDelivery", Effect = "Allow",
      Action = ["logs:CreateLogDelivery", "logs:GetLogDelivery", "logs:UpdateLogDelivery", "logs:DeleteLogDelivery", "logs:ListLogDeliveries",
      "logs:PutResourcePolicy", "logs:DescribeResourcePolicies", "logs:DescribeLogGroups"],
      Resource = "*"
    },
  ] })
}
resource "aws_iam_role_policy" "run" {
  count  = length(var.run_policies)
  role   = aws_iam_role.execution.id
  name   = "executor-run-${count.index}"
  policy = var.run_policies[count.index]
}
resource "aws_sfn_state_machine" "this" {
  name       = local.state_machine_name
  type       = "STANDARD"
  role_arn   = aws_iam_role.execution.arn
  definition = jsonencode(var.definition)
  logging_configuration {
    log_destination        = "${aws_cloudwatch_log_group.this.arn}:*"
    include_execution_data = false
    level                  = "ERROR"
  }
  tags       = var.tags
  depends_on = [aws_iam_role_policy.workflow, aws_iam_role_policy.run]
}
locals {
  policies = {
    # api, dashboard: start a job's workflow (the execution name is the job ID).
    start = {
      primary = jsonencode({ Version = "2012-10-17", Statement = [{
        Effect = "Allow", Action = ["states:StartExecution"], Resource = aws_sfn_state_machine.this.arn
      }] })
    }
    # api, dashboard: resume a waiting gate. Task tokens name no resource.
    signal = {
      primary = jsonencode({ Version = "2012-10-17", Statement = [{
        Effect = "Allow", Action = ["states:SendTaskSuccess", "states:SendTaskFailure"], Resource = "*"
      }] })
    }
    # api, dashboard: stop a workflow whose job holds no lease.
    stop = {
      primary = jsonencode({ Version = "2012-10-17", Statement = [{
        Effect   = "Allow", Action = ["states:StopExecution"],
        Resource = "arn:${local.partition}:states:${local.region}:${local.account}:execution:${local.state_machine_name}:*"
      }] })
    }
  }
}
