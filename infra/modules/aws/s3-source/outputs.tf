output "object_arns" {
  value       = local.object_arns
  description = "seifert-type=string[]; ARN patterns of the stack archive prefixes"
}
output "policies" {
  value       = local.policies
  description = "seifert-type=map(map(json-document)); seifert-keys=resolve.primary,fetch.primary; versioning and object reads for resolve, GetObjectVersion for fetch"
}
