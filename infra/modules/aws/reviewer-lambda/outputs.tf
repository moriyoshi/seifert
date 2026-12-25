output "policies" {
  value       = local.policies
  description = "seifert-type=map(map(json-document)); seifert-keys=invoke.primary; lambda:InvokeFunction on the reviewer function only"
}
