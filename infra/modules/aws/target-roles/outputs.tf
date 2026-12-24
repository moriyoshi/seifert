output "plan_role_arn" {
  value       = aws_iam_role.plan.arn
  description = "The read-only plan role: a registry stack's planAccess.roleArn."
}
output "target_role_arn" {
  value       = length(aws_iam_role.target) > 0 ? aws_iam_role.target[0].arn : ""
  description = "The target role: a registry stack's target.roleArn, or an empty string when none is created."
}
output "slot_trust_policy" {
  value       = local.slot_trust_policy
  description = "The trust policy document for a credential slot role (S8), or an empty string without slot principals."
}
