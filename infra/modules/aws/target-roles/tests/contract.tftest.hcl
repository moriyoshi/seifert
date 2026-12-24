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
    condition     = toset(keys(aws_iam_role_policy_attachment.plan)) == toset(["arn:aws:iam::aws:policy/ReadOnlyAccess"]) && output.slot_trust_policy == ""
    error_message = "The plan role reads only; no slot trust policy without slot principals."
  }
}
run "stacks_narrow_the_roles" {
  command = apply
  variables {
    stacks              = ["prod-network"]
    target_policy_arns  = []
    slot_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*"]
  }
  assert {
    condition     = jsondecode(aws_iam_role.plan.assume_role_policy).Statement[0].Condition.StringEquals == { "aws:RequestTag/seifert:stack" = ["prod-network"] } && length(aws_iam_role.target) == 0 && output.target_role_arn == ""
    error_message = "stacks restrict the seifert:stack tag; without target policies there is no target role."
  }
  assert {
    condition     = jsondecode(output.slot_trust_policy).Statement[0].Condition.ArnLike["aws:PrincipalArn"] == ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*"]
    error_message = "The slot trust policy trusts the given human principals."
  }
}
run "reject_bad_deployment_name" {
  command = plan
  variables {
    deployment_name = "Example_1"
  }
  expect_failures = [var.deployment_name]
}
