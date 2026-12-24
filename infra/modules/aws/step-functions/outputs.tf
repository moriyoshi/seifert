output "state_machine_arn" {
  value       = aws_sfn_state_machine.this.arn
  description = "errtraq-type=string; errtraq-keys=; The job workflow's state machine, the SEIFERT_STATE_MACHINE_ARN binding"
}
output "role_arn" {
  value       = aws_iam_role.execution.arn
  description = "errtraq-type=string; errtraq-keys=; The state machine's execution role"
}
output "policies" {
  value       = local.policies
  description = "errtraq-type=map; errtraq-keys=start,signal,stop; Policies by capability and purpose"
}
