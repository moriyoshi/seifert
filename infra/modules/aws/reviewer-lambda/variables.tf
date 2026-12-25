variable "function_arn" {
  type        = string
  description = "ARN of the reviewer function, optionally with a version or alias qualifier."
  validation {
    condition     = can(regex("^arn:aws(-cn|-us-gov)?:lambda:[a-z0-9-]+:[0-9]{12}:function:[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_$-]{1,128})?$", var.function_arn))
    error_message = "function_arn must be a Lambda function ARN."
  }
}
