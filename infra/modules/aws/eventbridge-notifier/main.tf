# The notifier's event bus for `notifier-eventbridge` (ARCHITECTURE.md, "Ports"): Seifert publishes
# approval and job events (stage opened, decision recorded, gate outcome, job finished) and the
# operator's own rules route them. `publish` (steps; api and dashboard by their rows) may put
# events on this bus only and only with the configured source.
resource "aws_cloudwatch_event_bus" "this" {
  count = var.bus_name == null ? 1 : 0
  name  = "${var.name}-events"
  tags  = var.tags
}
data "aws_cloudwatch_event_bus" "existing" {
  count = var.bus_name == null ? 0 : 1
  name  = var.bus_name
}
locals {
  bus_arn = var.bus_name == null ? aws_cloudwatch_event_bus.this[0].arn : data.aws_cloudwatch_event_bus.existing[0].arn
  publish = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = ["events:PutEvents"]
      Resource  = local.bus_arn
      Condition = { StringEquals = { "events:source" = var.event_source } }
    }]
  })
  policies = {
    publish = { primary = local.publish }
  }
}
