output "api_url" {
  value       = aws_apigatewayv2_api.this.api_endpoint
  description = "errtraq-type=string; errtraq-keys=; The HTTP API's endpoint"
}
output "api_id" {
  value       = aws_apigatewayv2_api.this.id
  description = "errtraq-type=string; errtraq-keys=; The HTTP API's ID"
}
