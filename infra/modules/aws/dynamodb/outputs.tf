# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/dynamodb/outputs.tf
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
output "table_name" {
  value       = aws_dynamodb_table.this.name
  description = "errtraq-type=string; errtraq-keys=; DynamoDB table name for runtime bindings"
}
output "table_arn" {
  value       = aws_dynamodb_table.this.arn
  description = "errtraq-type=string; errtraq-keys=; DynamoDB table ARN"
}
output "policies" {
  value       = local.policies
  description = "errtraq-type=map(map(json-document)); errtraq-keys=read.primary,write.primary,delete.primary,metadata-delete.primary,bundle-cleanup.primary,project-purge.primary,kv-delete.primary,kv-write.primary; JSON-encoded capability policies keyed by resource purpose"
}
