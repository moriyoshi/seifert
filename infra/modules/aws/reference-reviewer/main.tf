# The reference reviewer (ARCHITECTURE.md, "The reference reviewer (S11b)"): Seifert's own LLM
# reviewer as a Lambda function the deployment hosts, invoked asynchronously by `reviewer-lambda`
# with a signed request. Its own role (never a control-plane role): its logs, and `policy` from the
# reviewer's `reviewer-lambda` module (kms:Sign on its verdict key only, the API key's and the HMAC
# key's secrets, Bedrock inference). Its egress is Lambda's own, or the given subnets' (to the model
# endpoint and to Seifert's API callback), apart from the control plane. The handler never throws,
# so asynchronous retries are off: a second review of the same attempt would only be refused.
data "aws_partition" "current" {}
data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}
locals {
  vpc = length(var.subnet_ids) > 0
}
resource "aws_iam_role" "this" {
  name               = var.function_name
  assume_role_policy = data.aws_iam_policy_document.assume.json
  tags               = var.tags
}
resource "aws_cloudwatch_log_group" "this" {
  name              = "/aws/lambda/${var.function_name}"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}
resource "aws_iam_role_policy" "logs" {
  name   = "logs"
  role   = aws_iam_role.this.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.this.arn}:*" }] })
}
resource "aws_iam_role_policy" "reviewer" {
  name   = "reviewer"
  role   = aws_iam_role.this.id
  policy = var.policy
}
resource "aws_iam_role_policy" "vpc" {
  count  = local.vpc ? 1 : 0
  name   = "vpc-network-interfaces"
  role   = aws_iam_role.this.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"], Resource = ["*"] }] })
}
resource "aws_lambda_function" "this" {
  function_name    = var.function_name
  role             = aws_iam_role.this.arn
  package_type     = "Zip"
  runtime          = var.runtime
  handler          = var.handler
  filename         = var.artifact
  source_code_hash = filebase64sha256(var.artifact)
  memory_size      = var.memory_mb
  timeout          = var.timeout_sec
  architectures    = [var.architecture]
  environment { variables = var.environment }
  dynamic "vpc_config" {
    for_each = local.vpc ? [1] : []
    content {
      subnet_ids         = var.subnet_ids
      security_group_ids = var.security_group_ids
    }
  }
  lifecycle {
    precondition {
      condition     = (length(var.subnet_ids) == 0) == (length(var.security_group_ids) == 0)
      error_message = "subnet_ids and security_group_ids must be provided together."
    }
    precondition {
      condition     = sum(concat([0], [for key, value in var.environment : length(key) + length(value)])) <= 4096
      error_message = "The reviewer's environment exceeds Lambda's 4 KB limit."
    }
  }
  tags       = var.tags
  depends_on = [aws_iam_role_policy.logs, aws_iam_role_policy.reviewer, aws_iam_role_policy.vpc]
}
resource "aws_lambda_function_event_invoke_config" "this" {
  function_name                = aws_lambda_function.this.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = var.maximum_event_age_sec
}
