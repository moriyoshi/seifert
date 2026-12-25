variable "function_arn" {
  type        = string
  description = "ARN of the reviewer function, optionally with a version or alias qualifier."
  validation {
    condition     = can(regex("^arn:aws(-cn|-us-gov)?:lambda:[a-z0-9-]+:[0-9]{12}:function:[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_$-]{1,128})?$", var.function_arn))
    error_message = "function_arn must be a Lambda function ARN."
  }
}
variable "key_secret_arn" {
  type        = string
  description = "With auth: hmac, the full ARN of the Secrets Manager secret holding the key shared with the function."
  default     = null
  validation {
    condition     = var.key_secret_arn == null || can(regex("^arn:aws(-cn|-us-gov)?:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]{1,512}$", var.key_secret_arn))
    error_message = "key_secret_arn must be a Secrets Manager secret ARN."
  }
}
