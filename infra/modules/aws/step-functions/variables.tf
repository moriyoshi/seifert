variable "name" {
  type        = string
  description = "Deployment name used as the resource name prefix."
  validation {
    condition     = can(regex("^[a-zA-Z0-9][a-zA-Z0-9-]{0,39}$", var.name))
    error_message = "name must contain 1-40 letters, digits, or hyphens and start with a letter or digit."
  }
}
variable "tags" {
  type        = map(string)
  description = "Tags applied to supported resources."
  default     = {}
  validation {
    condition     = alltrue([for key in keys(var.tags) : length(key) > 0 && length(key) <= 128 && !startswith(lower(key), "aws:")])
    error_message = "Tag keys must be nonempty, at most 128 characters, and not start with aws:."
  }
}
variable "definition" {
  type        = any
  description = "The state machine's definition (orchestrator-sfn's stateMachineDefinition, with the executors' states_run_task outputs embedded)."
  validation {
    condition     = try(var.definition.QueryLanguage == "JSONata" && var.definition.StartAt != "", false)
    error_message = "definition must be a JSONata state machine definition."
  }
}
variable "steps_function_name" {
  type        = string
  description = "The steps function's name (<deployment>-<function id>): the state machine invokes it, and the execution role may invoke nothing else."
  validation {
    condition     = can(regex("^[a-zA-Z0-9_-]{1,64}$", var.steps_function_name))
    error_message = "steps_function_name must be a Lambda function name."
  }
}
variable "run_policies" {
  type        = list(string)
  description = "The executors' run policies (JSON): starting runner tasks and passing their roles."
  default     = []
  nullable    = false
}
variable "log_retention_days" {
  type        = number
  description = "Days the state machine's logs are kept."
  default     = 30
}
