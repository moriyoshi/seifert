# The runner's job role, shared by every executor of a deployment (ARCHITECTURE.md, "Runner writes",
# decided 2026-12-24; shared since S9). Each executor's module creates the runner's base identity
# (the ECS task role, the Lambda function's role) and names this role by its fixed name,
# `<name>-runner-job`; this module trusts exactly those base roles. The platform's module
# (`lambda-app`) calls it, since the role is no executor's own.
#
# - Trust: the base roles only, for `sts:AssumeRole` and `sts:TagSession`, with each of the tags
#   `seifert:job`, `seifert:stack`, `seifert:plan` non-empty, no other tag keys and no transitive
#   tags.
# - Permissions: the runner role's derived policies (scoped by the session tags), and assuming the
#   stacks' plan and target roles at `/seifert/<name>/` in any account with exactly its own tags and
#   a SourceIdentity (the `target-roles` module creates them, trusting this role by name). The
#   kms-vault key policies name it too (`runner_role_suffixes`).
data "aws_partition" "current" {}
locals {
  partition    = data.aws_partition.current.partition
  session_tags = ["seifert:job", "seifert:stack", "seifert:plan"]
}
resource "aws_iam_role" "job" {
  name                 = "${var.name}-runner-job"
  max_session_duration = 3600
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Sid    = "RunnerBaseRolesWithJobTags", Effect = "Allow", Principal = { AWS = var.base_role_arns },
    Action = ["sts:AssumeRole", "sts:TagSession"],
    Condition = {
      StringLike                  = { for key in local.session_tags : "aws:RequestTag/${key}" => "?*" }
      "ForAllValues:StringEquals" = { "aws:TagKeys" = local.session_tags }
      Null                        = { "sts:TransitiveTagKeys" = "true" }
    }
  }] })
  tags = var.tags
}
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
resource "aws_iam_role_policy" "derived" {
  count  = length(var.policies)
  role   = aws_iam_role.job.id
  name   = "derived-${count.index}"
  policy = var.policies[count.index]
}
