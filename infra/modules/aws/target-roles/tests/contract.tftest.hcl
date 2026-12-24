mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::222222222222:role/seifert/example/plan" }
  }
}
variables {
  deployment_name    = "example"
  control_account_id = "111111111111"
  target_policy_arns = ["arn:aws:iam::aws:policy/PowerUserAccess"]
}
run "roles_trust_only_the_job_role_with_tags_and_source_identity" {
  command = apply
  assert {
    condition     = aws_iam_role.plan.path == "/seifert/example/" && aws_iam_role.target[0].path == "/seifert/example/" && aws_iam_role.plan.name == "plan" && aws_iam_role.target[0].name == "target" && aws_iam_role.plan.max_session_duration == 3600
    error_message = "Both roles sit at the deployment's path, the one the job role may assume."
  }
  assert {
    condition = jsonencode(jsondecode(aws_iam_role.plan.assume_role_policy).Statement) == jsonencode([{
      Sid    = "SeifertRunnerJobRole", Effect = "Allow", Principal = { AWS = "arn:aws:iam::111111111111:role/example-runner-job" },
      Action = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
      Condition = {
        "ForAllValues:StringEquals" = { "aws:TagKeys" = ["seifert:job", "seifert:stack", "seifert:plan"] }
        Null                        = { "sts:TransitiveTagKeys" = "true" }
        StringLike                  = { "aws:RequestTag/seifert:job" = "?*", "aws:RequestTag/seifert:plan" = "?*", "aws:RequestTag/seifert:stack" = "?*", "sts:SourceIdentity" = "?*" }
      }
    }]) && aws_iam_role.target[0].assume_role_policy == aws_iam_role.plan.assume_role_policy
    error_message = "Only the runner's job role, with exactly the three tags (none transitive) and a SourceIdentity."
  }
  assert {
    condition     = toset(keys(aws_iam_role_policy_attachment.plan)) == toset(["arn:aws:iam::aws:policy/ReadOnlyAccess"]) && length(aws_iam_role.slot) == 0
    error_message = "The plan role reads only; no slot roles unless asked for."
  }
}
run "stacks_narrow_the_roles" {
  command = apply
  variables {
    stacks             = ["prod-network"]
    target_policy_arns = []
  }
  assert {
    condition     = jsondecode(aws_iam_role.plan.assume_role_policy).Statement[0].Condition.StringEquals == { "aws:RequestTag/seifert:stack" = ["prod-network"] } && length(aws_iam_role.target) == 0 && output.target_role_arn == ""
    error_message = "stacks restrict the seifert:stack tag; without target policies there is no target role."
  }
}
run "slot_roles_trust_human_principals_only" {
  command = apply
  variables {
    slot_roles = {
      prod = {
        principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_Deployer_*"]
        policy_arns    = ["arn:aws:iam::aws:policy/PowerUserAccess"]
      }
    }
  }
  assert {
    condition     = aws_iam_role.slot["prod"].name == "slot-prod" && aws_iam_role.slot["prod"].path == "/seifert-slots/example/" && aws_iam_role.slot["prod"].max_session_duration == 3600 && toset(keys(aws_iam_role_policy_attachment.slot)) == toset(["prod arn:aws:iam::aws:policy/PowerUserAccess"])
    error_message = "A slot role sits outside the job role's path, lasts an hour and carries its policies."
  }
  assert {
    condition = jsonencode(jsondecode(aws_iam_role.slot["prod"].assume_role_policy).Statement) == jsonencode([
      {
        Sid    = "HumanApprovers", Effect = "Allow", Principal = { AWS = ["arn:aws:iam::222222222222:root"] },
        Action = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
        Condition = {
          ArnLike                     = { "aws:PrincipalArn" = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_Deployer_*"] }
          "ForAllValues:StringEquals" = { "aws:TagKeys" = ["seifert:job", "seifert:stack", "seifert:plan"] }
          Null                        = { "sts:TransitiveTagKeys" = "true" }
          StringLike                  = { "aws:RequestTag/seifert:job" = "?*", "aws:RequestTag/seifert:plan" = "?*", "aws:RequestTag/seifert:stack" = "?*", "sts:SourceIdentity" = "?*" }
        }
      },
      {
        Sid       = "NeverSeifertRoles", Effect = "Deny", Principal = { AWS = "*" },
        Action    = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
        Condition = { ArnLike = { "aws:PrincipalArn" = ["arn:aws:iam::111111111111:role/example-*", "arn:aws:iam::*:role/seifert/example/*"] } }
      },
    ])
    error_message = "Only the named human principals, with a SourceIdentity and Seifert's tags; never a Seifert role."
  }
}
run "reject_slot_roles_trusting_seifert" {
  command = plan
  variables {
    slot_roles = {
      prod = { principal_arns = ["arn:aws:iam::111111111111:role/example-runner-job"], policy_arns = [] }
    }
  }
  expect_failures = [var.slot_roles]
}
run "reject_bad_deployment_name" {
  command = plan
  variables {
    deployment_name = "Example_1"
  }
  expect_failures = [var.deployment_name]
}
