# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/lambda-app/main.tf
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
# Adapted to Seifert (S6c): the control plane's functions (api, steps, dashboard) on Lambda, one IAM
# role per function from the derived policies, the stack registry as a content-addressed object, and
# the api function behind an HTTP API (`../api-gateway`). The runner is not a function here: the
# executors run it (`ecs-runner`, `lambda-runner`); the runner's job role, shared by the executors
# and trusting their base roles, is created here through `../runner-job-role` (S9), since it is no
# single executor's. The dashboard function (S10) is exposed behind an existing ALB listener through
# `../alb-lambda-target` when `dashboard_alb` is set; it is never given a function URL.
locals {
  # Each registry version is its own object, so a function reads exactly the registry it was
  # configured with (and checks its SHA-256); a new registry is a new key and a new configuration.
  registry_sha256 = var.registry == null ? null : filesha256(var.registry.file)
  registry_key    = var.registry == null ? null : "registry/${local.registry_sha256}.json"
  environment = { for id, fn in var.functions : id => merge(
    fn.environment,
    { for key, value in try(var.json_environment[id], {}) : key => jsonencode(value) },
    { SEIFERT_ROLES = join(",", fn.roles) },
    # S11a: the steps role tells managed reviewers where to deliver verdicts (the HTTP API's
    # endpoint, which depends on the API resource only, not on the functions).
    contains(fn.roles, "steps") && length(local.api_function_ids) > 0 ? { SEIFERT_API_URL = module.api_gateway[0].api_url } : {},
    var.registry == null ? {} : { SEIFERT_REGISTRY = "s3://${var.registry.bucket}/${local.registry_key}", SEIFERT_REGISTRY_SHA256 = local.registry_sha256 },
  ) }
  policies               = { for item in flatten([for id, fn in var.functions : [for index, policy in fn.policies : { key = "${id}-${index}", id = id, policy = policy }]]) : item.key => item }
  secret_functions       = { for id, fn in var.functions : id => fn if length(fn.secret_reads) > 0 }
  vpc_enabled            = length(var.vpc_subnet_ids) > 0 && length(var.vpc_security_group_ids) > 0
  vpc_functions          = local.vpc_enabled ? { for id, fn in var.functions : id => fn if fn.vpc } : {}
  vpc_policy             = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"], Resource = ["*"] }] })
  api_function_ids       = [for id, fn in var.functions : id if contains(fn.http, "api")]
  dashboard_function_ids = [for id, fn in var.functions : id if contains(fn.http, "dashboard")]
}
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
resource "aws_iam_role" "function" {
  for_each           = var.functions
  name               = "${var.name}-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.assume.json
  tags               = var.tags
  lifecycle {
    precondition {
      condition     = sum(concat([0], [for policy in each.value.policies : length(jsonencode(jsondecode(policy)))])) <= 10240
      error_message = "Aggregate inline policies exceed the 10240-character IAM role limit."
    }
  }
}
resource "aws_cloudwatch_log_group" "function" {
  for_each          = var.functions
  name              = "/aws/lambda/${var.name}-${each.key}"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}
resource "aws_iam_role_policy" "logs" {
  for_each = var.functions
  name     = "logs"
  role     = aws_iam_role.function[each.key].id
  policy   = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.function[each.key].arn}:*" }] })
}
resource "aws_iam_role_policy" "capability" {
  for_each = local.policies
  name     = "capability-${each.key}"
  role     = aws_iam_role.function[each.value.id].id
  policy   = each.value.policy
}
resource "aws_iam_role_policy" "secret_reads" {
  for_each = local.secret_functions
  name     = "secret-reads"
  role     = aws_iam_role.function[each.key].id
  policy   = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = distinct(each.value.secret_reads) }] })
}
resource "aws_iam_role_policy" "registry" {
  for_each = var.registry == null ? {} : var.functions
  name     = "registry"
  role     = aws_iam_role.function[each.key].id
  policy   = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["s3:GetObject"], Resource = "arn:${data.aws_partition.current.partition}:s3:::${var.registry.bucket}/${local.registry_key}" }] })
}
resource "aws_iam_role_policy" "vpc" {
  for_each = local.vpc_functions
  name     = "vpc-network-interfaces"
  role     = aws_iam_role.function[each.key].id
  policy   = local.vpc_policy
}
resource "aws_s3_object" "registry" {
  count         = var.registry == null ? 0 : 1
  bucket        = var.registry.bucket
  key           = local.registry_key
  source        = var.registry.file
  source_hash   = local.registry_sha256
  content_type  = "application/json"
  force_destroy = var.protection == "disposable"
  tags          = var.tags
}
resource "aws_lambda_function" "function" {
  for_each         = var.functions
  function_name    = "${var.name}-${each.key}"
  role             = aws_iam_role.function[each.key].arn
  package_type     = "Zip"
  runtime          = var.runtime
  handler          = var.handler
  filename         = each.value.artifact
  source_code_hash = filebase64sha256(each.value.artifact)
  memory_size      = each.value.memory_mb
  timeout          = each.value.timeout_sec
  architectures    = [each.value.architecture]
  environment { variables = local.environment[each.key] }
  dynamic "vpc_config" {
    for_each = contains(keys(local.vpc_functions), each.key) ? [1] : []
    content {
      subnet_ids         = var.vpc_subnet_ids
      security_group_ids = var.vpc_security_group_ids
    }
  }
  lifecycle {
    precondition {
      condition     = (length(var.vpc_subnet_ids) == 0) == (length(var.vpc_security_group_ids) == 0)
      error_message = "VPC subnet IDs and security group IDs must be provided together."
    }
    precondition {
      # Lambda limits a function's environment to 4 KB, names included.
      condition     = sum(concat([0], [for key, value in local.environment[each.key] : length(key) + length(value)])) <= 4096
      error_message = "The function's environment exceeds Lambda's 4 KB limit."
    }
  }
  tags       = var.tags
  depends_on = [aws_iam_role_policy.logs, aws_iam_role_policy.vpc, aws_iam_role_policy.registry, aws_s3_object.registry]
}
# The Bearer-JWS API behind an HTTP API; the function verifies every request itself.
module "api_gateway" {
  count                = length(local.api_function_ids) == 0 ? 0 : 1
  source               = "../api-gateway"
  name                 = var.name
  tags                 = var.tags
  function_name        = aws_lambda_function.function[local.api_function_ids[0]].function_name
  function_invoke_arn  = aws_lambda_function.function[local.api_function_ids[0]].invoke_arn
  log_retention_days   = var.log_retention_days
  throttle_burst_limit = var.api_throttle.burst
  throttle_rate_limit  = var.api_throttle.rate
}

# The runner's job role (S9): the executors name it, so it trusts their base roles and holds the
# runner role's derived policies.
module "runner_job_role" {
  count          = length(var.runner_base_role_arns) == 0 ? 0 : 1
  source         = "../runner-job-role"
  name           = var.name
  tags           = var.tags
  base_role_arns = var.runner_base_role_arns
  policies       = var.runner_job_policies
}

# The dashboard behind an existing ALB listener (S10): sign-in at the load balancer, or forward only
# behind Verified Access. The function verifies the proxy assertion on every request itself.
module "dashboard_alb" {
  count              = var.dashboard_alb == null ? 0 : 1
  source             = "../alb-lambda-target"
  name               = var.name
  tags               = var.tags
  listener_arn       = var.dashboard_alb.listener_arn
  host               = var.dashboard_alb.host
  priority           = var.dashboard_alb.priority
  session_timeout    = var.dashboard_alb.session_timeout
  forward_only       = var.dashboard_alb.forward_only
  auth               = var.dashboard_alb.auth
  oidc_client_secret = var.dashboard_oidc_client_secret
  function_name      = aws_lambda_function.function[local.dashboard_function_ids[0]].function_name
  function_arn       = aws_lambda_function.function[local.dashboard_function_ids[0]].arn
}

# Hosted reference reviewers (S11b, "The reference reviewer (S11b)"): each its own function and
# role (`<deployment>-reviewer-<name>`), the reviewer's ZIP, its environment (no key material), and
# the policy its `reviewer-lambda` module made. Never grouped with a control-plane function.
module "reviewer" {
  for_each           = var.reviewers
  source             = "../reference-reviewer"
  function_name      = each.value.function_name
  tags               = var.tags
  artifact           = each.value.artifact
  runtime            = var.runtime
  handler            = var.handler
  memory_mb          = each.value.memory_mb
  timeout_sec        = each.value.timeout_sec
  architecture       = each.value.architecture
  environment        = merge(each.value.environment, { for key, value in try(var.reviewer_json_environment[each.key], {}) : key => jsonencode(value) })
  policy             = each.value.policy
  subnet_ids         = each.value.subnet_ids
  security_group_ids = each.value.security_group_ids
  log_retention_days = var.log_retention_days
}
