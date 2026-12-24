output "bucket_name" {
  value       = aws_s3_bucket.this.bucket
  description = "seifert-type=string; The archive bucket (SEIFERT_AUDIT_BUCKET)"
}
output "bucket_arn" {
  value       = local.arn
  description = "seifert-type=string; ARN of the archive bucket"
}
output "policies" {
  value       = local.policies
  description = "seifert-type=map(map(json-document)); seifert-keys=export.primary; s3:PutObject under audit/ and decisions/ only"
}
