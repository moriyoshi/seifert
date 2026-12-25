output "policies" {
  value       = local.policies
  description = "seifert-type=map(map(json-document)); seifert-keys=invoke.primary; secretsmanager:GetSecretValue on the HMAC key's secret only"
}
