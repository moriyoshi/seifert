# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/s3/tests/contract.tftest.hcl
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
# Rewritten for Seifert's prefixes and lifecycle.
mock_provider "aws" {}
run "policies_and_lifecycle" {
  command = apply
  variables {
    name = "example"
    tags = {}
  }
  assert {
    condition = alltrue([for purpose, prefixes in { primary = ["plans/", "jobs/"] } :
      jsonencode(jsondecode(output.policies.read[purpose])) == jsonencode({ Version = "2012-10-17", Statement = [
        { Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectVersion"], Resource = [for prefix in prefixes : "${aws_s3_bucket.this.arn}/${prefix}*"] },
        { Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.this.arn, Condition = { StringLike = { "s3:prefix" = [for prefix in prefixes : "${prefix}*"] } } }
      ] }) &&
      jsonencode(jsondecode(output.policies.write[purpose])) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["s3:PutObject", "s3:AbortMultipartUpload"], Resource = [for prefix in prefixes : "${aws_s3_bucket.this.arn}/${prefix}*"] }] }) &&
      jsonencode(jsondecode(output.policies.delete[purpose])) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["s3:DeleteObject"], Resource = [for prefix in prefixes : "${aws_s3_bucket.this.arn}/${prefix}*"] }] }) &&
      jsonencode(jsondecode(output.policies.list[purpose])) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.this.arn, Condition = { StringLike = { "s3:prefix" = [for prefix in prefixes : "${prefix}*"] } } }] })
    ])
    error_message = "Every S3 policy must match its capability and prefix-scoped resources exactly."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["read", "write", "delete", "list", "job-read", "job-write"]) && alltrue([for policies in values(output.policies) : toset(keys(policies)) == toset(["primary"])])
    error_message = "Policy output shape must match the descriptor."
  }
  assert {
    condition     = aws_s3_bucket_public_access_block.this.block_public_acls && aws_s3_bucket_public_access_block.this.block_public_policy && aws_s3_bucket_public_access_block.this.ignore_public_acls && aws_s3_bucket_public_access_block.this.restrict_public_buckets && one(one(aws_s3_bucket_server_side_encryption_configuration.this.rule).apply_server_side_encryption_by_default).sse_algorithm == "AES256" && !aws_s3_bucket.this.force_destroy && aws_s3_bucket_ownership_controls.this.rule[0].object_ownership == "BucketOwnerEnforced" && jsondecode(aws_s3_bucket_policy.tls.policy).Statement[0].Condition.Bool["aws:SecureTransport"] == "false"
    error_message = "Public access, encryption, ownership and TLS must remain secure."
  }
  assert {
    condition     = aws_s3_bucket_versioning.this.versioning_configuration[0].status == "Enabled" && one([for rule in aws_s3_bucket_lifecycle_configuration.this.rule : rule.abort_incomplete_multipart_upload[0].days_after_initiation if rule.id == "abort-incomplete-uploads"]) == 7 && { for rule in aws_s3_bucket_lifecycle_configuration.this.rule : rule.filter[0].prefix => rule.noncurrent_version_expiration[0].noncurrent_days if startswith(rule.id, "expire-noncurrent-") } == { "plans/" = 1, "jobs/" = 30 } && length(aws_s3_bucket_lifecycle_configuration.this.rule) == 3
    error_message = "Versioning is on; incomplete uploads abort after 7 days; old plan versions expire after 1 day and old job versions after 30; nothing current expires."
  }
}
run "runner_policies_scoped_by_session_tags" {
  command = apply
  variables {
    name = "example"
    tags = {}
  }
  assert {
    condition = jsonencode(jsondecode(output.policies["job-read"].primary)) == jsonencode({ Version = "2012-10-17", Statement = [
      { Sid = "ReadJobObjects", Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectVersion"], Resource = "${aws_s3_bucket.this.arn}/jobs/$${aws:PrincipalTag/seifert:job}/*", Condition = { Null = { "aws:PrincipalTag/seifert:job" = "false" } } },
      { Sid = "ReadPlanObjects", Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectVersion"], Resource = "${aws_s3_bucket.this.arn}/plans/$${aws:PrincipalTag/seifert:plan}/*", Condition = { Null = { "aws:PrincipalTag/seifert:plan" = "false" } } },
      { Sid = "ListJobObjects", Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.this.arn, Condition = { Null = { "aws:PrincipalTag/seifert:job" = "false" }, StringLike = { "s3:prefix" = ["jobs/$${aws:PrincipalTag/seifert:job}/*"] } } },
      { Sid = "ListPlanObjects", Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.this.arn, Condition = { Null = { "aws:PrincipalTag/seifert:plan" = "false" }, StringLike = { "s3:prefix" = ["plans/$${aws:PrincipalTag/seifert:plan}/*"] } } },
    ] })
    error_message = "The runner reads only its own job's and plan's objects, and only with the tags present."
  }
  assert {
    condition = jsonencode(jsondecode(output.policies["job-write"].primary)) == jsonencode({ Version = "2012-10-17", Statement = [
      { Sid = "WriteJobObjects", Effect = "Allow", Action = ["s3:PutObject"], Resource = "${aws_s3_bucket.this.arn}/jobs/$${aws:PrincipalTag/seifert:job}/*", Condition = { Null = { "aws:PrincipalTag/seifert:job" = "false" } } },
      { Sid = "WritePlanObjects", Effect = "Allow", Action = ["s3:PutObject"], Resource = "${aws_s3_bucket.this.arn}/plans/$${aws:PrincipalTag/seifert:plan}/*", Condition = { Null = { "aws:PrincipalTag/seifert:plan" = "false" } } },
    ] })
    error_message = "The runner writes only its own job's and plan's objects, and only with the tags present."
  }
  assert {
    condition     = !can(regex("s3:(\\*|DeleteObject|PutBucket|PutObjectAcl)", output.policies["job-write"].primary)) && !can(regex("\\\"Resource\\\":\\\"[^\\\"]*/(jobs|plans)/\\*\\\"", output.policies["job-read"].primary))
    error_message = "The runner policies must not delete, administer the bucket or reach other jobs' prefixes."
  }
}
run "custom_noncurrent_retention" {
  command = apply
  variables {
    name                              = "example"
    tags                              = {}
    noncurrent_version_retention_days = { plans = 3, jobs = 90 }
  }
  assert {
    condition     = { for rule in aws_s3_bucket_lifecycle_configuration.this.rule : rule.filter[0].prefix => rule.noncurrent_version_expiration[0].noncurrent_days if startswith(rule.id, "expire-noncurrent-") } == { "plans/" = 3, "jobs/" = 90 }
    error_message = "The configured retentions must reach their prefixes' lifecycle rules."
  }
}
run "partial_noncurrent_retention" {
  command = apply
  variables {
    name                              = "example"
    tags                              = {}
    noncurrent_version_retention_days = { jobs = 7 }
  }
  assert {
    condition     = { for rule in aws_s3_bucket_lifecycle_configuration.this.rule : rule.filter[0].prefix => rule.noncurrent_version_expiration[0].noncurrent_days if startswith(rule.id, "expire-noncurrent-") } == { "plans/" = 1, "jobs/" = 7 }
    error_message = "An unset prefix keeps its default."
  }
}
run "invalid_noncurrent_retention" {
  command = plan
  variables {
    name                              = "example"
    tags                              = {}
    noncurrent_version_retention_days = { plans = 0 }
  }
  expect_failures = [var.noncurrent_version_retention_days]
}
run "disposable_bucket" {
  command = apply
  variables {
    name       = "example"
    tags       = {}
    protection = "disposable"
  }
  assert {
    condition     = aws_s3_bucket.this.force_destroy
    error_message = "Disposable buckets must allow teardown."
  }
}
