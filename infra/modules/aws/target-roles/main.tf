# Installed by the operator in every target account (not part of Seifert's generated root): the
# read-only plan role and the target role that Seifert's runners assume (ARCHITECTURE.md, "Runner
# writes" and "Target access"), and the trust policy document a credential slot role uses (S8).
#
# - Both roles sit at the path /seifert/<deployment>/, which the runner's job role may assume
#   (`ecs-runner`) and the aws platform requires of every registry role.
# - They trust exactly the deployment's runner job role (by name; it is in another account), and
#   only with the three session tags `seifert:job`, `seifert:stack`, `seifert:plan` (non-empty, no
#   other keys, none transitive) and a SourceIdentity (the requester's canonical ID), so every
#   change in CloudTrail names the job and who asked for it. `stacks` narrows the roles to some
#   stacks by their `seifert:stack` tag.
# - Sessions last at most an hour (role chaining caps them there anyway).
data "aws_partition" "current" {}
locals {
  partition    = data.aws_partition.current.partition
  path         = "/seifert/${var.deployment_name}/"
  job_role_arn = "arn:${local.partition}:iam::${var.control_account_id}:role/${var.deployment_name}-runner-job"
  session_tags = ["seifert:job", "seifert:stack", "seifert:plan"]
  conditions = merge(
    {
      StringLike                  = merge({ for key in local.session_tags : "aws:RequestTag/${key}" => "?*" }, { "sts:SourceIdentity" = "?*" })
      "ForAllValues:StringEquals" = { "aws:TagKeys" = local.session_tags }
      Null                        = { "sts:TransitiveTagKeys" = "true" }
    },
    length(var.stacks) == 0 ? {} : { StringEquals = { "aws:RequestTag/seifert:stack" = var.stacks } },
  )
  trust = jsonencode({ Version = "2012-10-17", Statement = [{
    Sid       = "SeifertRunnerJobRole", Effect = "Allow", Principal = { AWS = local.job_role_arn },
    Action    = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
    Condition = local.conditions
  }] })
}
resource "aws_iam_role" "plan" {
  name                 = "plan"
  path                 = local.path
  assume_role_policy   = local.trust
  max_session_duration = 3600
  tags                 = var.tags
}
resource "aws_iam_role_policy_attachment" "plan" {
  for_each   = toset(var.plan_policy_arns)
  role       = aws_iam_role.plan.name
  policy_arn = each.value
}
resource "aws_iam_role" "target" {
  count                = length(var.target_policy_arns) == 0 ? 0 : 1
  name                 = "target"
  path                 = local.path
  assume_role_policy   = local.trust
  max_session_duration = 3600
  tags                 = var.tags
}
resource "aws_iam_role_policy_attachment" "target" {
  for_each   = length(var.target_policy_arns) == 0 ? toset([]) : toset(var.target_policy_arns)
  role       = aws_iam_role.target[0].name
  policy_arn = each.value
}
locals {
  # A credential slot role (S8) trusts human principals only, never Seifert's roles, and requires a
  # SourceIdentity. TODO(S8): principal binding and the exact conditions, with the slot design.
  slot_trust_policy = length(var.slot_principal_arns) == 0 ? "" : jsonencode({ Version = "2012-10-17", Statement = [{
    Sid       = "HumanApprovers", Effect = "Allow", Principal = { AWS = "*" },
    Action    = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
    Condition = { ArnLike = { "aws:PrincipalArn" = var.slot_principal_arns }, StringLike = { "sts:SourceIdentity" = "?*" } }
  }] })
}
