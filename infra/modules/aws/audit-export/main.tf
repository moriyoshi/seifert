# The audit archive (ARCHITECTURE.md, "Security posture"): the store's audit events and approval
# decision records, exported by the workflow (`audit-s3`, `AuditExporter`) as write-once objects.
# Object Lock is enabled at creation (it cannot be added later) with a default retention, so every
# object version is locked when written; versioning is on, as Object Lock requires. The `export`
# policy may only put objects under audit/ and decisions/: no delete, no retention or legal-hold
# change, no governance bypass, for any Seifert role.
data "aws_partition" "current" {}
locals {
  mode = coalesce(var.retention_mode, var.protection == "production" ? "COMPLIANCE" : "GOVERNANCE")
  arn  = "arn:${data.aws_partition.current.partition}:s3:::${aws_s3_bucket.this.bucket}"
}
resource "aws_s3_bucket" "this" {
  bucket              = "${var.name}-audit"
  object_lock_enabled = true
  force_destroy       = var.protection == "disposable"
  tags                = var.tags
}
resource "aws_s3_bucket_versioning" "this" {
  bucket = aws_s3_bucket.this.id
  versioning_configuration {
    status = "Enabled"
  }
}
resource "aws_s3_bucket_object_lock_configuration" "this" {
  bucket = aws_s3_bucket.this.id
  rule {
    default_retention {
      mode = local.mode
      days = var.retention_days
    }
  }
  depends_on = [aws_s3_bucket_versioning.this]
}
resource "aws_s3_bucket_public_access_block" "this" {
  bucket                  = aws_s3_bucket.this.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
resource "aws_s3_bucket_ownership_controls" "this" {
  bucket = aws_s3_bucket.this.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}
resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  bucket = aws_s3_bucket.this.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}
resource "aws_s3_bucket_policy" "this" {
  bucket = aws_s3_bucket.this.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "TlsOnly"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [local.arn, "${local.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.this]
}
locals {
  export = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["s3:PutObject"]
      Resource = ["${local.arn}/audit/*", "${local.arn}/decisions/*"]
    }]
  })
  policies = {
    export = { primary = local.export }
  }
}
