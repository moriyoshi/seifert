mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/example-runner-job" }
  }
}
variables {
  name = "example"
  tags = { app = "seifert" }
  base_role_arns = [
    "arn:aws:iam::111111111111:role/example-runner-task-0001",
    "arn:aws:iam::111111111111:role/example-runner-fn-0001",
  ]
}
run "job_role" {
  command = apply
  variables {
    policies = ["{\"Version\":\"2012-10-17\",\"Statement\":[]}"]
  }
  assert {
    condition     = aws_iam_role.job.name == "example-runner-job" && aws_iam_role.job.max_session_duration == 3600 && length(aws_iam_role_policy.derived) == 1
    error_message = "The job role has the fixed name the kms-vault key policies and the target roles name, and holds the derived policies."
  }
  assert {
    condition = jsonencode(jsondecode(aws_iam_role.job.assume_role_policy).Statement) == jsonencode([{
      Sid       = "RunnerBaseRolesWithJobTags", Effect = "Allow",
      Principal = { AWS = ["arn:aws:iam::111111111111:role/example-runner-task-0001", "arn:aws:iam::111111111111:role/example-runner-fn-0001"] },
      Action    = ["sts:AssumeRole", "sts:TagSession"],
      Condition = {
        "ForAllValues:StringEquals" = { "aws:TagKeys" = ["seifert:job", "seifert:stack", "seifert:plan"] }
        Null                        = { "sts:TransitiveTagKeys" = "true" }
        StringLike                  = { "aws:RequestTag/seifert:job" = "?*", "aws:RequestTag/seifert:plan" = "?*", "aws:RequestTag/seifert:stack" = "?*" }
      }
    }])
    error_message = "The job role trusts only the executors' base roles, with exactly the three session tags, none transitive."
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
    condition     = output.job_role_arn == aws_iam_role.job.arn && output.job_role_name == "example-runner-job"
    error_message = "Outputs."
  }
}
run "reject_no_base_roles" {
  command = plan
  variables {
    base_role_arns = []
  }
  expect_failures = [var.base_role_arns]
}
