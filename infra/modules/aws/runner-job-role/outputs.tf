output "job_role_arn" {
  value       = aws_iam_role.job.arn
  description = "errtraq-type=string; errtraq-keys=; The runner's job role (SEIFERT_JOB_ROLE_ARN)"
}
output "job_role_name" {
  value       = aws_iam_role.job.name
  description = "errtraq-type=string; errtraq-keys=; The runner's job role name, <name>-runner-job"
}
