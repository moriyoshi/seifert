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
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:ap-northeast-1:111111111111:cluster/example-runner" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-northeast-1:111111111111:log-group:/seifert/example/runner" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/example-runner" }
  }
}
variables {
  name       = "example"
  tags       = { app = "seifert" }
  vpc_id     = "vpc-0123456789abcdef0"
  subnet_ids = ["subnet-0123456789abcdef0"]
  image      = "111111111111.dkr.ecr.ap-northeast-1.amazonaws.com/seifert-runner@sha256:0000000000000000000000000000000000000000000000000000000000000000"
}
run "task_definition" {
  command = apply
  variables {
    job_role_policies = ["{\"Version\":\"2012-10-17\",\"Statement\":[]}"]
    environment       = { SEIFERT_LOG_LEVEL = "info" }
  }
  assert {
    condition     = aws_ecs_task_definition.this.family == "example-runner" && aws_ecs_task_definition.this.requires_compatibilities == toset(["FARGATE"]) && aws_ecs_task_definition.this.network_mode == "awsvpc" && aws_ecs_task_definition.this.cpu == "1024" && aws_ecs_task_definition.this.memory == "2048" && one(aws_ecs_task_definition.this.ephemeral_storage).size_in_gib == 21
    error_message = "A Fargate task definition with the configured size."
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].readonlyRootFilesystem && jsondecode(aws_ecs_task_definition.this.container_definitions)[0].stopTimeout == 120 && jsondecode(aws_ecs_task_definition.this.container_definitions)[0].linuxParameters.initProcessEnabled && jsondecode(aws_ecs_task_definition.this.container_definitions)[0].linuxParameters.capabilities.drop == ["ALL"] && jsondecode(aws_ecs_task_definition.this.container_definitions)[0].mountPoints == [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }] && one(aws_ecs_task_definition.this.volume).name == "tmp"
    error_message = "Read-only root, a writable /tmp volume, an init process, no capabilities and the longest stop timeout."
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment == [{ name = "SEIFERT_JOB_ROLE_ARN", value = aws_iam_role.job.arn }, { name = "SEIFERT_LOG_LEVEL", value = "info" }] && jsondecode(aws_ecs_task_definition.this.container_definitions)[0].logConfiguration.options["awslogs-group"] == "/seifert/example/runner"
    error_message = "Static settings and logs to the module's log group."
  }
  assert {
    condition     = aws_ecs_task_definition.this.task_role_arn == aws_iam_role.task.arn && aws_ecs_task_definition.this.execution_role_arn == aws_iam_role.execution.arn && length(aws_iam_role_policy.job) == 1 && aws_cloudwatch_log_group.this.skip_destroy
    error_message = "Task and execution roles are distinct; the job role holds the derived policies; production keeps logs."
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.task.policy).Statement == [{ Sid = "AssumeJobRole", Effect = "Allow", Action = ["sts:AssumeRole", "sts:TagSession"], Resource = aws_iam_role.job.arn }]
    error_message = "The task role may only assume the job role."
  }
  assert {
    condition = jsonencode(jsondecode(aws_iam_role.job.assume_role_policy).Statement) == jsonencode([{
      Sid = "RunnerTaskWithJobTags", Effect = "Allow", Principal = { AWS = aws_iam_role.task.arn }, Action = ["sts:AssumeRole", "sts:TagSession"],
      Condition = {
        "ForAllValues:StringEquals" = { "aws:TagKeys" = ["seifert:job", "seifert:stack", "seifert:plan"] }
        Null                        = { "sts:TransitiveTagKeys" = "true" }
        StringLike                  = { "aws:RequestTag/seifert:job" = "?*", "aws:RequestTag/seifert:plan" = "?*", "aws:RequestTag/seifert:stack" = "?*" }
      }
    }]) && aws_iam_role.job.max_session_duration == 3600
    error_message = "The job role trusts only the task role, with exactly the three session tags, none transitive."
  }
  assert {
    condition     = [for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : s.Sid] == ["WriteLogs", "EcrToken", "PullImage"] && one([for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : s.Resource if s.Sid == "PullImage"]) == "arn:aws:ecr:ap-northeast-1:111111111111:repository/seifert-runner"
    error_message = "The execution role pulls only the runner repository and writes only its logs."
  }
  assert {
    condition     = jsondecode(aws_iam_role.task.assume_role_policy).Statement[0].Principal.Service == "ecs-tasks.amazonaws.com" && jsondecode(aws_iam_role.task.assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == "111111111111"
    error_message = "Only ECS tasks of this account assume the roles."
  }
  assert {
    condition     = aws_vpc_security_group_egress_rule.https["0.0.0.0/0"].from_port == 443 && aws_vpc_security_group_egress_rule.https["0.0.0.0/0"].to_port == 443 && aws_vpc_security_group_egress_rule.https["0.0.0.0/0"].ip_protocol == "tcp" && length(aws_vpc_security_group_egress_rule.prefix_lists) == 0
    error_message = "HTTPS egress only."
  }
  assert {
    condition = jsonencode(jsondecode(output.policies.run.primary)) == jsonencode({ Version = "2012-10-17", Statement = [
      { Sid = "RunRunnerTasks", Effect = "Allow", Action = ["ecs:RunTask"], Resource = "arn:aws:ecs:ap-northeast-1:111111111111:task-definition/example-runner:*", Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.this.arn } } },
      { Sid = "WatchAndStopRunnerTasks", Effect = "Allow", Action = ["ecs:DescribeTasks", "ecs:StopTask"], Resource = "arn:aws:ecs:ap-northeast-1:111111111111:task/example-runner/*", Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.this.arn } } },
      { Sid = "TagAtLaunch", Effect = "Allow", Action = ["ecs:TagResource"], Resource = "arn:aws:ecs:ap-northeast-1:111111111111:task/example-runner/*", Condition = { StringEquals = { "ecs:CreateAction" = "RunTask" } } },
      { Sid = "PassRunnerRoles", Effect = "Allow", Action = ["iam:PassRole"], Resource = [aws_iam_role.task.arn, aws_iam_role.execution.arn], Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } } },
    ] })
    error_message = "run: this family in this cluster only, and the two roles passed to ECS only."
  }
  assert {
    condition     = jsondecode(output.run_task_settings) == { cluster = aws_ecs_cluster.this.arn, taskDefinition = "example-runner", containerName = "runner", subnets = ["subnet-0123456789abcdef0"], securityGroups = [aws_security_group.this.id] } && toset(keys(output.policies)) == toset(["run", "control"])
    error_message = "The adapter's settings and the output shapes match the descriptor."
  }
}
run "image_outside_ecr" {
  command = apply
  variables {
    image      = "registry.example.com/seifert-runner@sha256:0000000000000000000000000000000000000000000000000000000000000000"
    protection = "disposable"
  }
  assert {
    condition     = [for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : s.Sid] == ["WriteLogs"] && !aws_cloudwatch_log_group.this.skip_destroy
    error_message = "No ECR access for an image elsewhere; disposable logs go with the module."
  }
}
run "reject_unpinned_image" {
  command = plan
  variables {
    image = "111111111111.dkr.ecr.ap-northeast-1.amazonaws.com/seifert-runner:latest"
  }
  expect_failures = [var.image]
}
run "reject_job_values_in_static_environment" {
  command = plan
  variables {
    environment = { SEIFERT_STACK = "fixed" }
  }
  expect_failures = [var.environment]
}
run "reject_empty_subnets" {
  command = plan
  variables {
    subnet_ids = []
  }
  expect_failures = [var.subnet_ids]
}
run "job_role_assumes_target_roles_and_states_arguments" {
  command = apply
  variables {
    states_run_task_template = "{\"Cluster\":\"@@SEIFERT_ECS_CLUSTER_ARN@@\",\"TaskDefinition\":\"@@SEIFERT_ECS_TASK_FAMILY@@\",\"NetworkConfiguration\":{\"AwsvpcConfiguration\":{\"SecurityGroups\":[\"@@SEIFERT_ECS_SECURITY_GROUP@@\"]}},\"StartedBy\":\"{% $states.input.run.jobId %}\"}"
  }
  assert {
    condition     = aws_iam_role.job.name == "example-runner-job"
    error_message = "The job role has the fixed name the kms-vault key policies name."
  }
  assert {
    condition = jsonencode(jsondecode(aws_iam_role_policy.assume_targets.policy).Statement) == jsonencode([{
      Sid      = "AssumeTargetRolesWithJobTags", Effect = "Allow", Action = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
      Resource = "arn:aws:iam::*:role/seifert/example/*",
      Condition = {
        "ForAllValues:StringEquals" = { "aws:TagKeys" = ["seifert:job", "seifert:stack", "seifert:plan"] }
        Null                        = { "sts:SourceIdentity" = "false", "sts:TransitiveTagKeys" = "true" }
        StringEquals                = { "aws:RequestTag/seifert:job" = "$${aws:PrincipalTag/seifert:job}", "aws:RequestTag/seifert:plan" = "$${aws:PrincipalTag/seifert:plan}", "aws:RequestTag/seifert:stack" = "$${aws:PrincipalTag/seifert:stack}" }
      }
    }])
    error_message = "The job role assumes only this deployment's target roles, with its own tags and a SourceIdentity."
  }
  assert {
    condition     = output.states_run_task == { Cluster = aws_ecs_cluster.this.arn, TaskDefinition = "example-runner", NetworkConfiguration = { AwsvpcConfiguration = { SecurityGroups = [aws_security_group.this.id] } }, StartedBy = "{% $states.input.run.jobId %}" }
    error_message = "The placeholders are replaced with the module's ARNs; JSONata expressions are kept."
  }
}
