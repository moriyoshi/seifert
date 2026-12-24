# The runner on ECS Fargate for the `executor-ecs` adapter (ARCHITECTURE.md, "Runner" and
# "Timeouts"). One cluster and one task definition; each job is one task started by RunTask with
# the job ID, stack and plan as `SEIFERT_JOB_ID`, `SEIFERT_STACK`, `SEIFERT_PLAN_ID` (the adapter's
# `runTaskRequest`, shared with the state machine).
#
# - The container's root filesystem is read-only; `/tmp` is a writable volume on the task's
#   ephemeral storage (the runner's `workRoot`). An init process reaps orphans and forwards signals.
# - `stopTimeout` is 120 s, Fargate's maximum: StopTask sends SIGTERM, which the runner treats as
#   cancellation (one SIGINT to Terraform, the hard stop after its cancel grace, then its report),
#   and only after 120 s does ECS send SIGKILL.
# - No public IP and no ingress; the security group allows HTTPS egress only (AWS endpoints and the
#   source hosts: a security group allows addresses, not host names, so `egress_cidr_blocks` and
#   `egress_prefix_list_ids` (the S3 prefix list) narrow it; a host-name allow-list for
#   api.github.com and codeload.github.com needs a proxy or AWS Network Firewall: Later).
# - The execution role can only pull the image and write this log group. The task role is the
#   runner's base identity and may do one thing: assume the job role with the session tags
#   `seifert:job`, `seifert:stack`, `seifert:plan` (ARCHITECTURE.md, "Runner writes", decided
#   2026-12-24). The job role holds the runner's derived policies, which are scoped by those tags;
#   its trust policy accepts only the task role, requires exactly those three tag keys with
#   non-empty values and refuses transitive tags.
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}
locals {
  partition   = data.aws_partition.current.partition
  account     = data.aws_caller_identity.current.account_id
  region      = data.aws_region.current.region
  family      = "${var.name}-runner"
  container   = "runner"
  ecr         = try(regex("^([0-9]{12})\\.dkr\\.ecr\\.([a-z0-9-]+)\\.amazonaws\\.com(?:\\.cn)?/([^:@]+)", var.image), null)
  ecr_repo    = local.ecr == null ? null : "arn:${local.partition}:ecr:${local.ecr[1]}:${local.ecr[0]}:repository/${local.ecr[2]}"
  task_prefix = "arn:${local.partition}:ecs:${local.region}:${local.account}:task/${aws_ecs_cluster.this.name}"
}
resource "aws_ecs_cluster" "this" {
  name = local.family
  tags = var.tags
}
resource "aws_cloudwatch_log_group" "this" {
  name              = "/seifert/${var.name}/runner"
  retention_in_days = var.log_retention_days
  skip_destroy      = var.protection == "production"
  tags              = var.tags
}
locals {
  assume_ecs_tasks = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole",
    Condition = {
      StringEquals = { "aws:SourceAccount" = local.account }
      ArnLike      = { "aws:SourceArn" = "arn:${local.partition}:ecs:${local.region}:${local.account}:*" }
    }
  }] })
}
resource "aws_iam_role" "execution" {
  name_prefix        = "${substr(var.name, 0, 24)}-runner-exec-"
  assume_role_policy = local.assume_ecs_tasks
  tags               = var.tags
}
resource "aws_iam_role_policy" "execution" {
  role = aws_iam_role.execution.id
  policy = jsonencode({ Version = "2012-10-17", Statement = concat(
    [{ Sid = "WriteLogs", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.this.arn}:*" }],
    local.ecr_repo == null ? [] : [
      { Sid = "EcrToken", Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = "*" },
      { Sid = "PullImage", Effect = "Allow", Action = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"], Resource = local.ecr_repo },
    ],
  ) })
}
resource "aws_iam_role" "task" {
  name_prefix        = "${substr(var.name, 0, 24)}-runner-task-"
  assume_role_policy = local.assume_ecs_tasks
  tags               = var.tags
}
resource "aws_iam_role_policy" "task" {
  role = aws_iam_role.task.id
  name = "assume-job-role"
  policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Sid = "AssumeJobRole", Effect = "Allow", Action = ["sts:AssumeRole", "sts:TagSession"], Resource = aws_iam_role.job.arn
  }] })
}
locals {
  session_tags = ["seifert:job", "seifert:stack", "seifert:plan"]
}
# The job role's name is fixed (`<name>-runner-job`): the kms-vault module's key policies name it
# (`runner_role_suffixes`), since passing its ARN would make the two modules depend on each other.
resource "aws_iam_role" "job" {
  name                 = "${var.name}-runner-job"
  max_session_duration = 3600
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Sid    = "RunnerTaskWithJobTags", Effect = "Allow", Principal = { AWS = aws_iam_role.task.arn },
    Action = ["sts:AssumeRole", "sts:TagSession"],
    Condition = {
      StringLike                  = { for key in local.session_tags : "aws:RequestTag/${key}" => "?*" }
      "ForAllValues:StringEquals" = { "aws:TagKeys" = local.session_tags }
      Null                        = { "sts:TransitiveTagKeys" = "true" }
    }
  }] })
  tags = var.tags
}
# The job role assumes the stacks' plan and target roles. They are the `target-roles` module's, at
# the path `/seifert/<name>/` in each target account (the aws platform refuses registry roles
# elsewhere), so this policy needs no registry: any such role, with exactly the job session's own
# tags (no others, none transitive) and a SourceIdentity. The target roles' trust policies accept
# only this role with those tags and a SourceIdentity.
resource "aws_iam_role_policy" "assume_targets" {
  role = aws_iam_role.job.id
  name = "assume-target-roles"
  policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Sid      = "AssumeTargetRolesWithJobTags", Effect = "Allow",
    Action   = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
    Resource = "arn:${local.partition}:iam::*:role/seifert/${var.name}/*",
    Condition = {
      StringEquals                = { for key in local.session_tags : "aws:RequestTag/${key}" => "$${aws:PrincipalTag/${key}}" }
      "ForAllValues:StringEquals" = { "aws:TagKeys" = local.session_tags }
      Null                        = { "sts:TransitiveTagKeys" = "true", "sts:SourceIdentity" = "false" }
    }
  }] })
}
resource "aws_iam_role_policy" "job" {
  count  = length(var.job_role_policies)
  role   = aws_iam_role.job.id
  name   = "derived-${count.index}"
  policy = var.job_role_policies[count.index]
}
resource "aws_security_group" "this" {
  name_prefix = "${substr(var.name, 0, 24)}-runner-"
  description = "Seifert ${var.name} runner tasks: HTTPS egress only"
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
# HTTPS to AWS-managed prefix lists (com.amazonaws.<region>.s3 for a gateway endpoint), so egress
# can be narrowed below 0.0.0.0/0 where the network reaches the other endpoints privately.
resource "aws_vpc_security_group_egress_rule" "prefix_lists" {
  for_each          = toset(var.egress_prefix_list_ids)
  security_group_id = aws_security_group.this.id
  description       = "HTTPS to a managed prefix list"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  prefix_list_id    = each.value
}
resource "aws_ecs_task_definition" "this" {
  family                   = local.family
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.cpu)
  memory                   = tostring(var.memory)
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.architecture
  }
  ephemeral_storage {
    size_in_gib = var.ephemeral_storage_gib
  }
  volume {
    name = "tmp"
  }
  container_definitions = jsonencode([{
    name                   = local.container
    image                  = var.image
    essential              = true
    readonlyRootFilesystem = true
    stopTimeout            = 120
    linuxParameters = {
      initProcessEnabled = true
      capabilities       = { drop = ["ALL"] }
    }
    mountPoints = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]
    environment = [for key, value in merge(var.environment, { SEIFERT_JOB_ROLE_ARN = aws_iam_role.job.arn }) : { name = key, value = value }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.this.name
        "awslogs-region"        = local.region
        "awslogs-stream-prefix" = local.container
      }
    }
  }])
  tags = var.tags
}
locals {
  # The state machine's `ecs:runTask.sync` arguments (executor-ecs's `toStatesParameters`), with
  # this module's ARNs in place of the descriptor's placeholders.
  states_run_task = jsondecode(replace(replace(replace(var.states_run_task_template,
    "@@SEIFERT_ECS_CLUSTER_ARN@@", aws_ecs_cluster.this.arn),
    "@@SEIFERT_ECS_TASK_FAMILY@@", aws_ecs_task_definition.this.family),
  "@@SEIFERT_ECS_SECURITY_GROUP@@", aws_security_group.this.id))
  policies = {
    # The `steps` role: start runner tasks of this family in this cluster, watch and stop them.
    run = {
      primary = jsonencode({ Version = "2012-10-17", Statement = [
        {
          Sid       = "RunRunnerTasks", Effect = "Allow", Action = ["ecs:RunTask"],
          Resource  = "arn:${local.partition}:ecs:${local.region}:${local.account}:task-definition/${local.family}:*",
          Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.this.arn } }
        },
        {
          Sid       = "WatchAndStopRunnerTasks", Effect = "Allow", Action = ["ecs:DescribeTasks", "ecs:StopTask"],
          Resource  = "${local.task_prefix}/*",
          Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.this.arn } }
        },
        {
          Sid       = "TagAtLaunch", Effect = "Allow", Action = ["ecs:TagResource"], Resource = "${local.task_prefix}/*",
          Condition = { StringEquals = { "ecs:CreateAction" = "RunTask" } }
        },
        {
          Sid       = "PassRunnerRoles", Effect = "Allow", Action = ["iam:PassRole"],
          Resource  = [aws_iam_role.task.arn, aws_iam_role.execution.arn],
          Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
        },
      ] })
    }
    # The `steps` role (Finalize and Watch): find a job's task, watch it and stop it. Starting tasks
    # is the workflow engine's (`run`, held by the state machine's role).
    control = {
      primary = jsonencode({ Version = "2012-10-17", Statement = [
        {
          Sid       = "FindRunnerTasks", Effect = "Allow", Action = ["ecs:ListTasks"], Resource = "*",
          Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.this.arn } }
        },
        {
          Sid       = "WatchAndStopRunnerTasks", Effect = "Allow", Action = ["ecs:DescribeTasks", "ecs:StopTask"],
          Resource  = "${local.task_prefix}/*",
          Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.this.arn } }
        },
      ] })
    }
  }
}
