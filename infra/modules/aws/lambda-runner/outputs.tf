output "function_name" {
  value       = aws_lambda_function.this.function_name
  description = "errtraq-type=string; errtraq-keys=; The runner function"
}
output "function_arn" {
  value       = aws_lambda_function.this.arn
  description = "errtraq-type=string; errtraq-keys=; The runner function's ARN"
}
output "base_role_arn" {
  value       = aws_iam_role.base.arn
  description = "errtraq-type=string; errtraq-keys=; The function's role (the runner's base identity: it may only assume the job role, write its logs and attach to the VPC); the job role trusts it"
}
output "security_group_id" {
  value       = aws_security_group.this.id
  description = "errtraq-type=string; errtraq-keys=; The runner function's security group"
}
output "log_group_name" {
  value       = aws_cloudwatch_log_group.this.name
  description = "errtraq-type=string; errtraq-keys=; The runner's log group"
}
output "run_task_settings" {
  value = jsonencode({
    functionName = aws_lambda_function.this.arn
  })
  description = "errtraq-type=string; errtraq-keys=; The executor-lambda adapter's settings as JSON, the SEIFERT_LAMBDA_RUNNER binding"
}
output "policies" {
  value       = local.policies
  description = "errtraq-type=map(map(json-document)); errtraq-keys=run.primary; JSON-encoded capability policies keyed by capability and resource purpose"
}
output "states_run_task" {
  value       = local.states_run_task
  description = "errtraq-type=json; errtraq-keys=; The lambda:invoke arguments of the state machine's Run state for this executor"
}
