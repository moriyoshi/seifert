output "bus_arn" {
  value       = local.bus_arn
  description = "seifert-type=string; ARN of the event bus (SEIFERT_NOTIFIER_EVENT_BUS)"
}
output "policies" {
  value       = local.policies
  description = "seifert-type=map(map(json-document)); seifert-keys=publish.primary; events:PutEvents on the bus with the configured source"
}
