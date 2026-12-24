# The api function behind an API Gateway HTTP API (ARCHITECTURE.md, "Components"): one `$default`
# route with a Lambda proxy integration (payload format 2.0), the `$default` stage deployed
# automatically, throttled, with access logs. The API does no authentication of its own: the
# function verifies every request's Bearer JWS, so an authorizer would only duplicate it.
resource "aws_apigatewayv2_api" "this" {
  name          = "${var.name}-api"
  protocol_type = "HTTP"
  # Clients are CLIs and CI jobs; no browser calls this API, so no CORS configuration.
  tags = var.tags
}
resource "aws_apigatewayv2_integration" "api" {
  api_id                 = aws_apigatewayv2_api.this.id
  integration_type       = "AWS_PROXY"
  integration_uri        = var.function_invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 29000
}
resource "aws_apigatewayv2_route" "default" {
  api_id    = aws_apigatewayv2_api.this.id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}
resource "aws_cloudwatch_log_group" "access" {
  name              = "/seifert/${var.name}/api-access"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}
resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.this.id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit = var.throttle_burst_limit
    throttling_rate_limit  = var.throttle_rate_limit
  }
  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.access.arn
    # No headers: the Authorization header carries the caller's token.
    format = jsonencode({ requestId = "$context.requestId", ip = "$context.identity.sourceIp", method = "$context.httpMethod", path = "$context.path", status = "$context.status", latency = "$context.responseLatency", integrationError = "$context.integrationErrorMessage" })
  }
  tags = var.tags
}
resource "aws_lambda_permission" "api" {
  statement_id  = "ApiGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = var.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.this.execution_arn}/*/*"
}
