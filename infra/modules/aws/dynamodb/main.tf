# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/dynamodb/main.tf
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
# Rewritten for Seifert's single table (ARCHITECTURE.md, "Jobs, queueing and concurrency"); errtraq's
# indexes, schema item, shard guard and KV table are gone. Only the protection model is kept.
#
# No secondary index: every access pattern is a key read or a consistent query of one partition
# (a stack's queue, valid plans and audit trail, a plan's decisions, a job's runner records).
resource "aws_dynamodb_table" "this" {
  name                        = "${var.name}-store"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "PK"
  range_key                   = "SK"
  deletion_protection_enabled = var.protection == "production"
  attribute {
    name = "PK"
    type = "S"
  }
  attribute {
    name = "SK"
    type = "S"
  }
  point_in_time_recovery { enabled = true }
  server_side_encryption { enabled = true }
  # Credential records carry their expiry in epoch seconds; reads also ignore expired records,
  # because TTL deletion can lag by days. `TTL` itself is a DynamoDB reserved word.
  ttl {
    attribute_name = "ttlEpoch"
    enabled        = true
  }
  tags = var.tags
}
# prevent_destroy must be a literal, so production protection is this separate guard: any plan
# that destroys a production table is rejected before the table's deletion protection is even
# reached. Leaving production is an explicit step: `terraform state rm` of this guard (it owns no
# real object), then apply with `disposable`.
resource "terraform_data" "production_guard" {
  count      = var.protection == "production" ? 1 : 0
  depends_on = [aws_dynamodb_table.this]
  lifecycle { prevent_destroy = true }
}
locals {
  arn = aws_dynamodb_table.this.arn
  # The runner's session carries its job ID as the `seifert:job` tag (TODO(S6b): which session;
  # an ECS task role session has no tags of its own, see ARCHITECTURE.md "Runner writes").
  # `$${...}` is the IAM policy variable, escaped from Terraform interpolation.
  job_tag = "$${aws:PrincipalTag/seifert:job}"
  job_only = {
    "Null" = { "dynamodb:LeadingKeys" = "false", "aws:PrincipalTag/seifert:job" = "false" }
  }
  policies = {
    read = { primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"], Resource = [local.arn] }] }) }
    # TransactWriteItems has no IAM action of its own: it needs the actions of its items.
    write = { primary = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem", "dynamodb:GetItem"], Resource = [local.arn] }] }) }
    # The runner: its own job record and runner records to read, its runner records (`RUN#<job>`)
    # to write. The job record itself (status, version, fencing token) is never writable by it.
    job-write = { primary = jsonencode({ Version = "2012-10-17", Statement = [
      { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:Query"], Resource = [local.arn], Condition = merge(local.job_only, { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["JOB#${local.job_tag}", "RUN#${local.job_tag}"] } }) },
      { Effect = "Allow", Action = ["dynamodb:PutItem"], Resource = [local.arn], Condition = merge(local.job_only, { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["RUN#${local.job_tag}"] } }) }
    ] }) }
  }
}
