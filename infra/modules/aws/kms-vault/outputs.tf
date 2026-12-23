output "key_arn" {
  value       = aws_kms_key.this.arn
  description = "errtraq-type=string; errtraq-keys=; ARN of the symmetric vault key (SEIFERT_VAULT_KEY_ID)"
}
output "mac_key_arn" {
  value       = aws_kms_key.mac.arn
  description = "errtraq-type=string; errtraq-keys=; ARN of the HMAC_256 fingerprint key (SEIFERT_VAULT_MAC_KEY_ID)"
}
output "policies" {
  value       = local.policies
  description = "errtraq-type=map(map(json-document)); errtraq-keys=encrypt.primary,decrypt.primary,mac.primary; JSON-encoded capability policies keyed by capability and resource purpose"
}
