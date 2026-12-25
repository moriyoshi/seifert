output "policies" {
  value       = local.policies
  description = "seifert-type=map(map(json-document)); seifert-keys=invoke.primary; lambda:InvokeFunction on the reviewer function only"
}
output "function_arn" {
  value       = local.function_arn
  description = "seifert-type=string; seifert-keys=; The reviewer function's ARN (computed from the name for a hosted reference reviewer)"
}
output "verdict_jwks" {
  value       = local.verdict_jwks
  description = "seifert-type=json; seifert-keys=; A hosted reference reviewer's verdict key as a JWK set (the api's keys for it), null otherwise"
}
output "verdict_key_arn" {
  value       = local.hosted ? aws_kms_key.verdict[0].arn : ""
  description = "seifert-type=string; seifert-keys=; A hosted reference reviewer's KMS verdict key, an empty string otherwise"
}
output "function_policy" {
  value       = local.function_policy
  description = "seifert-type=json-document; seifert-keys=; A hosted reference reviewer function's own policy, null otherwise"
}
