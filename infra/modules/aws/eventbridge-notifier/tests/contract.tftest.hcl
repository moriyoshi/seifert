mock_provider "aws" {
  mock_resource "aws_cloudwatch_event_bus" {
    defaults = { arn = "arn:aws:events:ap-northeast-1:111111111111:event-bus/example-events" }
  }
  mock_data "aws_cloudwatch_event_bus" {
    defaults = { arn = "arn:aws:events:ap-northeast-1:111111111111:event-bus/default" }
  }
}
variables {
  name = "example"
}
run "creates_its_bus_and_publishes_only_there" {
  command = apply
  assert {
    condition     = aws_cloudwatch_event_bus.this[0].name == "example-events"
    error_message = "Without bus_name the module creates <name>-events."
  }
  assert {
    condition     = jsondecode(output.policies.publish.primary).Statement[0].Resource == output.bus_arn && jsondecode(output.policies.publish.primary).Statement[0].Action == ["events:PutEvents"]
    error_message = "publish is PutEvents on the bus only."
  }
  assert {
    condition     = jsondecode(output.policies.publish.primary).Statement[0].Condition.StringEquals["events:source"] == "seifert"
    error_message = "publish allows the configured source only."
  }
}
run "publishes_to_an_existing_bus" {
  command = apply
  variables {
    bus_name = "default"
  }
  assert {
    condition     = length(aws_cloudwatch_event_bus.this) == 0 && output.bus_arn == "arn:aws:events:ap-northeast-1:111111111111:event-bus/default"
    error_message = "With bus_name the module creates no bus and publishes to the named one."
  }
}
