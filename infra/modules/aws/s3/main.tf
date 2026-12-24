# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/s3/main.tf
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
resource "aws_s3_bucket" "this" {
  bucket_prefix = "${substr(lower(var.name), 0, 30)}-"
  tags          = var.tags
  force_destroy = var.protection == "disposable"
}
resource "aws_s3_bucket_public_access_block" "this" {
  bucket                  = aws_s3_bucket.this.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  bucket = aws_s3_bucket.this.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}
resource "aws_s3_bucket_ownership_controls" "this" {
  bucket = aws_s3_bucket.this.id
  rule { object_ownership = "BucketOwnerEnforced" }
}
resource "aws_s3_bucket_policy" "tls" {
  bucket = aws_s3_bucket.this.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Sid       = "DenyInsecureTransport", Effect = "Deny", Principal = "*", Action = "s3:*",
    Resource  = [aws_s3_bucket.this.arn, "${aws_s3_bucket.this.arn}/*"],
    Condition = { Bool = { "aws:SecureTransport" = "false" } }
  }] })
  depends_on = [aws_s3_bucket_public_access_block.this]
}
# Seifert's prefixes (ARCHITECTURE.md, "Ports": Blob): `plans/<planId>/` holds `plan.bin` and the plan
# JSON a plan job wrote and its apply reads; `jobs/<jobId>/` holds redacted logs and results.
# Versioning keeps an overwritten or deleted plan file recoverable (the apply also checks the hash
# against the plan record); noncurrent versions expire after a per-prefix retention, short for
# `plans/` by default because plan files hold sensitive values.
# The runner's `job-read` and `job-write` are confined to its own plan's and job's directory by
# the `seifert:plan` and `seifert:job` tags of its IAM session, and grant nothing when a tag is
# absent (an unlock job has no plan). TODO(S7): the audit export bucket with Object Lock, with
# the exporter that writes it (with the approval decisions it must carry).
resource "aws_s3_bucket_versioning" "this" {
  bucket = aws_s3_bucket.this.id
  versioning_configuration { status = "Enabled" }
}
resource "aws_s3_bucket_lifecycle_configuration" "this" {
  bucket     = aws_s3_bucket.this.id
  depends_on = [aws_s3_bucket_versioning.this]
  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload { days_after_initiation = 7 }
  }
  dynamic "rule" {
    for_each = var.noncurrent_version_retention_days
    content {
      id     = "expire-noncurrent-${rule.key}"
      status = "Enabled"
      filter { prefix = "${rule.key}/" }
      noncurrent_version_expiration { noncurrent_days = rule.value }
    }
  }
}
locals {
  prefixes = {
    primary = ["plans/", "jobs/"]
  }
  policies = {
    for capability, actions in {
      read   = ["s3:GetObject", "s3:GetObjectVersion"]
      write  = ["s3:PutObject", "s3:AbortMultipartUpload"]
      delete = ["s3:DeleteObject"]
      list   = ["s3:ListBucket"]
      } : capability => {
      for purpose, prefixes in local.prefixes : purpose => capability == "list" ? jsonencode({
        Version = "2012-10-17"
        Statement = [{
          Effect    = "Allow", Action = actions, Resource = aws_s3_bucket.this.arn,
          Condition = { StringLike = { "s3:prefix" = [for prefix in prefixes : "${prefix}*"] } }
        }]
        }) : capability == "read" ? jsonencode({
        Version = "2012-10-17"
        Statement = [
          { Effect = "Allow", Action = actions, Resource = [for prefix in prefixes : "${aws_s3_bucket.this.arn}/${prefix}*"] },
          { Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.this.arn,
          Condition = { StringLike = { "s3:prefix" = [for prefix in prefixes : "${prefix}*"] } } }
        ]
        }) : jsonencode({
        Version = "2012-10-17"
        Statement = [{
          Effect   = "Allow", Action = actions,
          Resource = [for prefix in prefixes : "${aws_s3_bucket.this.arn}/${prefix}*"]
        }]
      })
    }
  }
}
locals {
  # `$${...}` is the IAM policy variable, escaped from Terraform interpolation.
  runner_scopes = {
    job  = { tag = "aws:PrincipalTag/seifert:job", prefix = "jobs/$${aws:PrincipalTag/seifert:job}/" }
    plan = { tag = "aws:PrincipalTag/seifert:plan", prefix = "plans/$${aws:PrincipalTag/seifert:plan}/" }
  }
  runner_policies = {
    job-read = {
      primary = jsonencode({
        Version = "2012-10-17"
        Statement = concat(
          [for scope, s in local.runner_scopes : {
            Sid       = "Read${title(scope)}Objects", Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectVersion"]
            Resource  = "${aws_s3_bucket.this.arn}/${s.prefix}*"
            Condition = { Null = { (s.tag) = "false" } }
          }],
          [for scope, s in local.runner_scopes : {
            Sid       = "List${title(scope)}Objects", Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.this.arn
            Condition = { Null = { (s.tag) = "false" }, StringLike = { "s3:prefix" = ["${s.prefix}*"] } }
          }],
        )
      })
    }
    job-write = {
      primary = jsonencode({
        Version = "2012-10-17"
        Statement = [for scope, s in local.runner_scopes : {
          Sid       = "Write${title(scope)}Objects", Effect = "Allow", Action = ["s3:PutObject"]
          Resource  = "${aws_s3_bucket.this.arn}/${s.prefix}*"
          Condition = { Null = { (s.tag) = "false" } }
        }]
      })
    }
  }
}
