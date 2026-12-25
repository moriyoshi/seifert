output "cluster_arn" {
  value       = aws_ecs_cluster.this.arn
  description = "errtraq-type=string; errtraq-keys=; The runner cluster"
}
output "task_definition_family" {
  value       = aws_ecs_task_definition.this.family
  description = "errtraq-type=string; errtraq-keys=; The runner task definition family (RunTask starts its latest revision)"
}
output "task_definition_arn" {
  value       = aws_ecs_task_definition.this.arn
  description = "errtraq-type=string; errtraq-keys=; The current revision"
}
output "container_name" {
  value       = local.container
  description = "errtraq-type=string; errtraq-keys=; The runner container, whose environment RunTask overrides"
}
output "security_group_id" {
  value       = aws_security_group.this.id
  description = "errtraq-type=string; errtraq-keys=; The runner tasks' security group"
}
output "subnet_ids" {
  value       = var.subnet_ids
  description = "errtraq-type=string[]; errtraq-keys=; The runner tasks' subnets"
}
output "task_role_arn" {
  value       = aws_iam_role.task.arn
  description = "errtraq-type=string; errtraq-keys=; The task role (the runner's base identity: it may only assume the job role)"
}
output "job_role_arn" {
  value       = local.job_role_arn
  description = "errtraq-type=string; errtraq-keys=; The deployment's job role this executor's runner assumes (SEIFERT_JOB_ROLE_ARN; the runner-job-role module's)"
}
output "base_role_arn" {
  value       = aws_iam_role.task.arn
  description = "errtraq-type=string; errtraq-keys=; The runner's base identity (the task role), which the job role trusts"
}
output "execution_role_arn" {
  value       = aws_iam_role.execution.arn
  description = "errtraq-type=string; errtraq-keys=; The execution role (image pull and logs only)"
}
output "log_group_name" {
  value       = aws_cloudwatch_log_group.this.name
  description = "errtraq-type=string; errtraq-keys=; The runner's log group"
}
output "run_task_settings" {
  value = jsonencode({
    cluster        = aws_ecs_cluster.this.arn
    taskDefinition = aws_ecs_task_definition.this.family
    containerName  = local.container
    subnets        = var.subnet_ids
    securityGroups = [aws_security_group.this.id]
  })
  description = "errtraq-type=string; errtraq-keys=; The executor-ecs adapter's settings (EcsRunnerSettings) as JSON, which the platform puts in SEIFERT_EXECUTORS for steps"
}
output "policies" {
  value       = local.policies
  description = "errtraq-type=map(map(json-document)); errtraq-keys=run.primary,control.primary; JSON-encoded capability policies keyed by capability and resource purpose"
}
output "states_run_task" {
  value       = local.states_run_task
  description = "errtraq-type=json; errtraq-keys=; The ecs:runTask.sync arguments of the state machine's Run state for this executor"
}
