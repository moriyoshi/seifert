# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/dynamodb/tests/contract.tftest.hcl
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
# Rewritten for Seifert's single table.
mock_provider "aws" {}
run "table_and_permissions" {
  state_key = "production"
  command   = apply
  variables {
    name = "example"
    tags = {}
  }
  assert {
    condition     = aws_dynamodb_table.this.name == "example-store" && aws_dynamodb_table.this.hash_key == "PK" && aws_dynamodb_table.this.range_key == "SK" && aws_dynamodb_table.this.billing_mode == "PAY_PER_REQUEST" && aws_dynamodb_table.this.point_in_time_recovery[0].enabled && aws_dynamodb_table.this.server_side_encryption[0].enabled && aws_dynamodb_table.this.ttl[0].enabled && aws_dynamodb_table.this.ttl[0].attribute_name == "ttlEpoch" && aws_dynamodb_table.this.deletion_protection_enabled
    error_message = "Table keys, recovery, encryption, the ttlEpoch TTL and production protection must match."
  }
  assert {
    condition     = length(aws_dynamodb_table.this.global_secondary_index) == 0 && toset([for a in aws_dynamodb_table.this.attribute : "${a.name}:${a.type}"]) == toset(["PK:S", "SK:S"])
    error_message = "The table has no secondary index and string keys only."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["read", "write", "job-write"])
    error_message = "The policies are exactly the store capabilities the requirement rows name."
  }
  assert {
    condition     = jsonencode(jsondecode(output.policies.read.primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"], Resource = [aws_dynamodb_table.this.arn] }] }) && jsonencode(jsondecode(output.policies.write.primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem", "dynamodb:GetItem"], Resource = [aws_dynamodb_table.this.arn] }] })
    error_message = "Read and write hold only their precise actions on the table."
  }
  assert {
    condition     = jsonencode(jsondecode(output.policies["job-write"].primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:Query"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["JOB#$${aws:PrincipalTag/seifert:job}", "RUN#$${aws:PrincipalTag/seifert:job}"] }, "Null" = { "aws:PrincipalTag/seifert:job" = "false", "dynamodb:LeadingKeys" = "false" } } }, { Effect = "Allow", Action = ["dynamodb:PutItem"], Resource = [aws_dynamodb_table.this.arn], Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["RUN#$${aws:PrincipalTag/seifert:job}"] }, "Null" = { "aws:PrincipalTag/seifert:job" = "false", "dynamodb:LeadingKeys" = "false" } } }] })
    error_message = "The runner reads its own job and writes only its own runner records, never the job record."
  }
  assert {
    condition     = alltrue(flatten([for resources in values(output.policies) : [for policy in values(resources) : length(policy) <= 2048]]))
    error_message = "Every policy must fit its inline-policy budget."
  }
  assert {
    condition     = length(terraform_data.production_guard) == 1
    error_message = "A production table has the guard that refuses its destruction."
  }
}
run "disposable" {
  state_key = "disposable"
  command   = apply
  variables {
    name       = "custom"
    tags       = {}
    protection = "disposable"
  }
  assert {
    condition     = !aws_dynamodb_table.this.deletion_protection_enabled && length(terraform_data.production_guard) == 0
    error_message = "A disposable table has no deletion protection and no guard."
  }
}
run "reject_bad_name" {
  command = plan
  variables {
    name = "bad_name"
    tags = {}
  }
  expect_failures = [var.name]
}
