variable "function_name" {
  type        = string
  description = "The function's name (<deployment>-reviewer-<name>), also its role's and log group's."
  validation {
    condition     = can(regex("^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$", var.function_name))
    error_message = "function_name must be 1-64 letters, digits or hyphens."
  }
}
variable "tags" {
  type    = map(string)
  default = {}
}
variable "artifact" {
  type        = string
  description = "The reviewer's ZIP (seifert build: functions/reviewer.zip)."
}
variable "runtime" {
  type    = string
  default = "nodejs22.x"
}
variable "handler" {
  type    = string
  default = "index.handler"
}
variable "memory_mb" {
  type    = number
  default = 512
}
variable "timeout_sec" {
  type        = number
  description = "The function's timeout: a review ends (and delivers an abstention) before it."
  default     = 900
  validation {
    condition     = var.timeout_sec >= 60 && var.timeout_sec <= 900
    error_message = "timeout_sec must be from 60 to 900."
  }
}
variable "architecture" {
  type    = string
  default = "arm64"
  validation {
    condition     = contains(["arm64", "x86_64"], var.architecture)
    error_message = "architecture must be arm64 or x86_64."
  }
}
variable "environment" {
  type        = map(string)
  description = "SEIFERT_REVIEWER_* (core's REFERENCE_ENV): no key material, only ARNs, IDs and public keys."
}
variable "policy" {
  type        = string
  description = "The reviewer's own policy (reviewer-lambda's function_policy output)."
}
variable "subnet_ids" {
  type    = list(string)
  default = []
}
variable "security_group_ids" {
  type    = list(string)
  default = []
}
variable "log_retention_days" {
  type    = number
  default = 30
}
variable "maximum_event_age_sec" {
  type        = number
  description = "How long Lambda keeps an event queued; a review's deadline is at most an hour."
  default     = 3600
  validation {
    condition     = var.maximum_event_age_sec >= 60 && var.maximum_event_age_sec <= 21600
    error_message = "maximum_event_age_sec must be from 60 to 21600."
  }
}
