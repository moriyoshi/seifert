output "function_arn" {
  value       = aws_lambda_function.this.arn
  description = "seifert-type=string; seifert-keys=; The reviewer function's ARN"
}
output "function_name" {
  value       = aws_lambda_function.this.function_name
  description = "seifert-type=string; seifert-keys=; The reviewer function's name"
}
output "role_arn" {
  value       = aws_iam_role.this.arn
  description = "seifert-type=string; seifert-keys=; The reviewer function's role"
}
output "environment_variables" {
  value       = aws_lambda_function.this.environment[0].variables
  description = "seifert-type=map; seifert-keys=; The function's environment (names, ARNs and public keys only)"
}
