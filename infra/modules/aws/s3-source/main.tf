# Policies for the `source-s3` adapter (ARCHITECTURE.md, "Sources"). The buckets are the operator's
# and must have versioning enabled; this module creates no resources. `resolve` (api) checks the
# bucket's versioning and reads the current version's metadata (a HEAD without a version needs
# s3:GetObject); `fetch` (runner) may read named versions only.
# TODO(S6): scope `fetch` to the job's stack by session tag, and wire the module into the root.
data "aws_partition" "current" {}
locals {
  bucket_arns = distinct([for l in var.locations : "arn:${data.aws_partition.current.partition}:s3:::${l.bucket}"])
  object_arns = [for l in var.locations : "arn:${data.aws_partition.current.partition}:s3:::${l.bucket}/${l.prefix}*"]
  policies = {
    resolve = {
      primary = jsonencode({
        Version = "2012-10-17"
        Statement = [
          { Effect = "Allow", Action = ["s3:GetBucketVersioning"], Resource = local.bucket_arns },
          { Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectVersion"], Resource = local.object_arns },
        ]
      })
    }
    fetch = {
      primary = jsonencode({
        Version   = "2012-10-17"
        Statement = [{ Effect = "Allow", Action = ["s3:GetObjectVersion"], Resource = local.object_arns }]
      })
    }
  }
}
