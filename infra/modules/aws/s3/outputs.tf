# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/s3/outputs.tf
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
output "bucket_name" {
  value       = aws_s3_bucket.this.id
  description = "errtraq-type=string; errtraq-keys=; Private S3 bucket name"
}
output "bucket_arn" {
  value       = aws_s3_bucket.this.arn
  description = "errtraq-type=string; errtraq-keys=; Private S3 bucket ARN"
}
output "policies" {
  value       = merge(local.policies, local.runner_policies)
  description = "errtraq-type=map(map(json-document)); errtraq-keys=read.primary,write.primary,delete.primary,list.primary,job-read.primary,job-write.primary; JSON-encoded capability policies keyed by resource purpose; job-read and job-write are the runner's, scoped by its session tags"
}
