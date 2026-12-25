# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/lambda-app/outputs.tf
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md. Adapted to Seifert (S6c).
output "api_url" {
  value       = length(module.api_gateway) > 0 ? module.api_gateway[0].api_url : ""
  description = "errtraq-type=string; errtraq-keys=; The HTTP API's URL in front of the api function, or an empty string when no function serves the api over HTTP"
}
output "function_names" {
  value       = { for id, fn in aws_lambda_function.function : id => fn.function_name }
  description = "errtraq-type=map; errtraq-keys=; Function names by physical function ID"
}
output "function_arns" {
  value       = { for id, fn in aws_lambda_function.function : id => fn.arn }
  description = "errtraq-type=map; errtraq-keys=; Function ARNs by physical function ID"
}
output "role_arns" {
  value       = { for id, role in aws_iam_role.function : id => role.arn }
  description = "errtraq-type=map; errtraq-keys=; Function role ARNs by physical function ID"
}
output "registry_key" {
  value       = local.registry_key == null ? "" : local.registry_key
  description = "errtraq-type=string; errtraq-keys=; The stack registry's object key (registry/<sha256>.json), or an empty string without a registry"
}
output "runner_job_role_arn" {
  value       = length(module.runner_job_role) > 0 ? module.runner_job_role[0].job_role_arn : ""
  description = "errtraq-type=string; errtraq-keys=; The runner's job role shared by the executors, or an empty string without executors"
}
