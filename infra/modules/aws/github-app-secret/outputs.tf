output "secret_arn" {
  value       = aws_secretsmanager_secret.this.arn
  description = "seifert-type=string; ARN of the secret holding the GitHub App private key PEM"
}
output "policies" {
  value       = local.policies
  description = "seifert-type=map(map(json-document)); seifert-keys=resolve.primary,mint.primary,publish.primary; secretsmanager:GetSecretValue on the one secret"
}
