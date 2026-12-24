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
}
variable "function_name" {
  type        = string
  description = "The api function's name."
}
variable "function_invoke_arn" {
  type        = string
  description = "The api function's invoke ARN (the integration URI)."
}
variable "log_retention_days" {
  type        = number
  description = "Days the access logs are kept."
  default     = 30
}
variable "throttle_burst_limit" {
  type        = number
  description = "The default route's burst limit."
  default     = 50
  validation {
    condition     = var.throttle_burst_limit >= 1 && floor(var.throttle_burst_limit) == var.throttle_burst_limit
    error_message = "throttle_burst_limit must be a positive integer."
  }
}
variable "throttle_rate_limit" {
  type        = number
  description = "The default route's steady rate (requests per second)."
  default     = 20
  validation {
    condition     = var.throttle_rate_limit > 0
    error_message = "throttle_rate_limit must be positive."
  }
}
