# The runner on AWS Lambda for the `executor-lambda` adapter (ARCHITECTURE.md, "Runner", "The Lambda
# executor (S9)" and "Timeouts"). One function running the runner image as a container image; each
# job phase is one invocation whose payload carries the job ID, stack, plan, phase and run token
# (the adapter's `invokePayload`, shared with the state machine's `lambda:invoke`).
#
# - Lambda's file system is read-only but for /tmp, the function's ephemeral storage (the runner's
#   work root). The runner serves one invocation at a time and clears /tmp around each.
# - The timeout is the executor's longest job plus the workflow's exit grace (at most 900 s).
#   Lambda has no stop API: the adapter's cancel writes a stop request to the runner's records,
#   which the runner polls; Lambda's timeout is the hard stop behind it.
# - No asynchronous retries and a 60 s maximum event age, so an invocation runs at most once (the
#   runner's phase claim catches a duplicate delivery).
# - In the private subnets with a security group allowing HTTPS egress only.
# - The function's role is the runner's base identity: it may write its logs, manage its network
#   interfaces and assume the deployment's job role (`<name>-runner-job`, owned by the platform's
#   module, which trusts this role's ARN) with the session tags `seifert:job`, `seifert:stack`,
#   `seifert:plan`. The runner hands these base credentials over to a re-executed image of itself
#   and refuses to run while any process environment Terraform could read still holds them.
# - Lambda pulls the image from ECR: in the same account it sets the repository policy itself
#   when whoever creates the function may (`ecr:SetRepositoryPolicy`); the role needs no ECR access.
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}
locals {
  partition     = data.aws_partition.current.partition
  account       = data.aws_caller_identity.current.account_id
  region        = data.aws_region.current.region
  function_name = "${var.name}-runner"
  function_arn  = "arn:${local.partition}:lambda:${local.region}:${local.account}:function:${local.function_name}"
  # The job role is the platform's (`lambda-app`), named so no module depends on another for it.
  job_role_arn = "arn:${local.partition}:iam::${local.account}:role/${var.name}-runner-job"
}
resource "aws_cloudwatch_log_group" "this" {
  name              = "/seifert/${var.name}/runner-lambda"
  retention_in_days = var.log_retention_days
  skip_destroy      = var.protection == "production"
  tags              = var.tags
}
resource "aws_iam_role" "base" {
  name_prefix = "${substr(var.name, 0, 24)}-runner-fn-"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole",
    Condition = {
      StringEquals = { "aws:SourceAccount" = local.account }
      ArnLike      = { "aws:SourceArn" = local.function_arn }
    }
  }] })
  tags = var.tags
}
resource "aws_iam_role_policy" "base" {
  role = aws_iam_role.base.id
  name = "runner-base"
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Sid = "WriteLogs", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.this.arn}:*" },
    # Lambda attaches the function to the VPC with the function's role; these take no resource.
    {
      Sid      = "NetworkInterfaces", Effect = "Allow",
      Action   = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"],
      Resource = "*"
    },
    { Sid = "AssumeJobRole", Effect = "Allow", Action = ["sts:AssumeRole", "sts:TagSession"], Resource = local.job_role_arn },
  ] })
}
resource "aws_security_group" "this" {
  name_prefix = "${substr(var.name, 0, 24)}-runner-fn-"
  description = "Seifert ${var.name} runner function: HTTPS egress only"
  vpc_id      = var.vpc_id
  tags        = var.tags
}
resource "aws_vpc_security_group_egress_rule" "https" {
  for_each          = toset(var.egress_cidr_blocks)
  security_group_id = aws_security_group.this.id
  description       = "HTTPS to AWS endpoints and source hosts"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = each.value
}
resource "aws_vpc_security_group_egress_rule" "prefix_lists" {
  for_each          = toset(var.egress_prefix_list_ids)
  security_group_id = aws_security_group.this.id
  description       = "HTTPS to a managed prefix list"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  prefix_list_id    = each.value
}
resource "aws_lambda_function" "this" {
  function_name                  = local.function_name
  role                           = aws_iam_role.base.arn
  package_type                   = "Image"
  image_uri                      = var.image
  architectures                  = [var.architecture]
  memory_size                    = var.memory_mib
  timeout                        = var.timeout_sec
  reserved_concurrent_executions = var.reserved_concurrency
  ephemeral_storage {
    size = var.ephemeral_storage_mib
  }
  vpc_config {
    subnet_ids         = var.subnet_ids
    security_group_ids = [aws_security_group.this.id]
  }
  environment {
    variables = merge(var.environment, { SEIFERT_JOB_ROLE_ARN = local.job_role_arn })
  }
  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.this.name
  }
  tags       = var.tags
  depends_on = [aws_iam_role_policy.base]
}
resource "aws_lambda_function_event_invoke_config" "this" {
  function_name                = aws_lambda_function.this.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 60
}
locals {
  # The state machine's `lambda:invoke` arguments (executor-lambda's `statesInvokeArguments`), with
  # this module's function in place of the descriptor's placeholder.
  states_run_task = jsondecode(replace(var.states_invoke_template, "@@SEIFERT_LAMBDA_FUNCTION_ARN@@", aws_lambda_function.this.arn))
  policies = {
    # The workflow engine (the state machine's role): invoke the runner function.
    run = {
      primary = jsonencode({ Version = "2012-10-17", Statement = [{
        Sid      = "InvokeRunner", Effect = "Allow", Action = ["lambda:InvokeFunction"],
        Resource = [aws_lambda_function.this.arn, "${aws_lambda_function.this.arn}:*"]
      }] })
    }
  }
}
