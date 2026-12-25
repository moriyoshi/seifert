# The runner on ECS Fargate for the `executor-ecs` adapter (ARCHITECTURE.md, "Runner" and
# "Timeouts"). One cluster and one task definition; each job is one task started by RunTask with
# the job ID, stack and plan as `SEIFERT_JOB_ID`, `SEIFERT_STACK`, `SEIFERT_PLAN_ID` (the adapter's
# `runTaskRequest`, shared with the state machine).
#
# - The container's root filesystem is read-only; `/tmp` is a writable volume on the task's
#   ephemeral storage (the runner's `workRoot`).
# - No init process (`initProcessEnabled = false`, S9 follow-up): the runner is the container's
#   PID 1. ECS puts the task role's `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` and the metadata
#   endpoints in the container's environment, and an init would keep them in its own
#   `/proc/1/environ`, which Terraform's `file()` can read. The runner hands them over to a
#   re-executed image of itself and refuses to start while any readable environ still holds one
#   (ARCHITECTURE.md, "Base credentials per executor"). As PID 1 it handles SIGTERM itself (the
#   kernel delivers to a namespace's init only the signals it handles); Node does not reap
#   re-parented orphans, which stay zombies until the task ends (one job per task; see the journal).
#   No `pidMode`: the container has its own PID namespace, so no other container's process is
#   visible.
# - `stopTimeout` is 120 s, Fargate's maximum: StopTask sends SIGTERM, which the runner treats as
#   cancellation (one SIGINT to Terraform, the hard stop after its cancel grace, then its report),
#   and only after 120 s does ECS send SIGKILL.
# - No public IP and no ingress; the security group allows HTTPS egress only (AWS endpoints and the
#   source hosts: a security group allows addresses, not host names, so `egress_cidr_blocks` and
#   `egress_prefix_list_ids` (the S3 prefix list) narrow it; a host-name allow-list for
#   api.github.com and codeload.github.com needs a proxy or AWS Network Firewall: Later).
# - The execution role can only pull the image and write this log group. The task role is the
#   runner's base identity and may do one thing: assume the deployment's job role
#   (`<name>-runner-job`, the `runner-job-role` module's, shared by every executor since S9) with
#   the session tags `seifert:job`, `seifert:stack`, `seifert:plan` (ARCHITECTURE.md, "Runner
#   writes", decided 2026-12-24). The job role holds the runner's derived policies, which are
#   scoped by those tags, and trusts the executors' base roles only (`base_role_arn`).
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
  # The job role is the deployment's, shared by its executors (`runner-job-role`, called by the
  # platform's module, which trusts this module's task role): named, so neither module depends on
  # the other for it. The kms-vault key policies and the target roles name it the same way.
  job_role_arn = "arn:${local.partition}:iam::${local.account}:role/${var.name}-runner-job"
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
    Sid = "AssumeJobRole", Effect = "Allow", Action = ["sts:AssumeRole", "sts:TagSession"], Resource = local.job_role_arn
  }] })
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
      initProcessEnabled = false
      capabilities       = { drop = ["ALL"] }
    }
    mountPoints = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]
    environment = [for key, value in merge(var.environment, { SEIFERT_JOB_ROLE_ARN = local.job_role_arn }) : { name = key, value = value }]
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
