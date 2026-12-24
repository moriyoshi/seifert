# Installed by the operator in every target account (not part of Seifert's generated root): the
# read-only plan role and the target role that Seifert's runners assume (ARCHITECTURE.md, "Runner
# writes" and "Target access"), and the credential slot roles approvers assume (S8).
#
# - Both roles sit at the path /seifert/<deployment>/, which the runner's job role may assume
#   (`ecs-runner`) and the aws platform requires of every registry role.
# - They trust exactly the deployment's runner job role (by name; it is in another account), and
#   only with the three session tags `seifert:job`, `seifert:stack`, `seifert:plan` (non-empty, no
#   other keys, none transitive) and a SourceIdentity (the requester's canonical ID), so every
#   change in CloudTrail names the job and who asked for it. `stacks` narrows the roles to some
#   stacks by their `seifert:stack` tag.
# - Sessions last at most an hour (role chaining caps them there anyway).
# - Slot roles (`slot_roles`, ARCHITECTURE.md "Approver-supplied credentials", assume mode) sit at
#   /seifert-slots/<deployment>/, outside the path the job role may assume. They trust only the
#   given human principals (Identity Center permission-set roles, IAM users), with a SourceIdentity
#   (the approver's canonical ID) and Seifert's three session tags, and deny every role of the
#   deployment (its control-plane roles by name prefix and every /seifert/<deployment>/ role), so a
#   Seifert identity can never assume them. The approver's own policy must allow sts:AssumeRole,
#   sts:TagSession and sts:SetSourceIdentity on them.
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
  slot_path = "/seifert-slots/${var.deployment_name}/"
  seifert_roles = [
    "arn:${local.partition}:iam::${var.control_account_id}:role/${var.deployment_name}-*",
    "arn:${local.partition}:iam::*:role/seifert/${var.deployment_name}/*",
  ]
  slot_trust = { for id, slot in var.slot_roles : id => jsonencode({ Version = "2012-10-17", Statement = [
    {
      Sid       = "HumanApprovers", Effect = "Allow",
      Principal = { AWS = sort(distinct([for arn in slot.principal_arns : "arn:${local.partition}:iam::${split(":", arn)[4]}:root"])) },
      Action    = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
      Condition = {
        ArnLike                     = { "aws:PrincipalArn" = slot.principal_arns }
        StringLike                  = merge({ for key in local.session_tags : "aws:RequestTag/${key}" => "?*" }, { "sts:SourceIdentity" = "?*" })
        "ForAllValues:StringEquals" = { "aws:TagKeys" = local.session_tags }
        Null                        = { "sts:TransitiveTagKeys" = "true" }
      }
    },
    {
      Sid       = "NeverSeifertRoles", Effect = "Deny", Principal = { AWS = "*" },
      Action    = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
      Condition = { ArnLike = { "aws:PrincipalArn" = local.seifert_roles } }
    },
  ] }) }
}
resource "aws_iam_role" "slot" {
  for_each             = var.slot_roles
  name                 = "slot-${each.key}"
  path                 = local.slot_path
  assume_role_policy   = local.slot_trust[each.key]
  max_session_duration = 3600
  tags                 = var.tags
}
resource "aws_iam_role_policy_attachment" "slot" {
  for_each   = { for pair in flatten([for id, slot in var.slot_roles : [for arn in slot.policy_arns : { key = "${id} ${arn}", role = id, arn = arn }]]) : pair.key => pair }
  role       = aws_iam_role.slot[each.value.role].name
  policy_arn = each.value.arn
}
