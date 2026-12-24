mock_provider "aws" {
  mock_resource "aws_apigatewayv2_api" {
    defaults = { id = "abc123", api_endpoint = "https://abc123.execute-api.ap-northeast-1.amazonaws.com", execution_arn = "arn:aws:execute-api:ap-northeast-1:111111111111:abc123" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-northeast-1:111111111111:log-group:/seifert/example/api-access" }
  }
}
variables {
  name                = "example"
  function_name       = "example-api"
  function_invoke_arn = "arn:aws:apigateway:ap-northeast-1:lambda:path/2015-03-31/functions/arn:aws:lambda:ap-northeast-1:111111111111:function:example-api/invocations"
}
run "http_api_to_the_api_function" {
  command = apply
  assert {
    condition     = aws_apigatewayv2_api.this.protocol_type == "HTTP" && aws_apigatewayv2_route.default.route_key == "$default" && aws_apigatewayv2_integration.api.integration_type == "AWS_PROXY" && aws_apigatewayv2_integration.api.payload_format_version == "2.0"
    error_message = "One default route, a Lambda proxy integration with payload format 2.0."
  }
  assert {
    condition     = aws_lambda_permission.api.principal == "apigateway.amazonaws.com" && aws_lambda_permission.api.source_arn == "arn:aws:execute-api:ap-northeast-1:111111111111:abc123/*/*" && aws_lambda_permission.api.function_name == "example-api"
    error_message = "Only this API invokes the function."
  }
  assert {
    condition     = one(aws_apigatewayv2_stage.default.default_route_settings).throttling_burst_limit == 50 && !strcontains(one(aws_apigatewayv2_stage.default.access_log_settings).format, "authorization")
    error_message = "Throttled, and the access log leaves the Authorization header out."
  }
  assert {
    condition     = output.api_url == "https://abc123.execute-api.ap-northeast-1.amazonaws.com"
    error_message = "The endpoint is the output."
  }
}
run "reject_bad_throttle" {
  command = plan
  variables {
    throttle_burst_limit = 0
  }
  expect_failures = [var.throttle_burst_limit]
}
