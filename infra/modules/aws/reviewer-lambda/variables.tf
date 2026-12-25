variable "function_arn" {
  type        = string
  description = "ARN of the operator's reviewer function, optionally with a version or alias qualifier (null with hosted)."
  default     = null
  validation {
    condition     = var.function_arn == null || can(regex("^arn:aws(-cn|-us-gov)?:lambda:[a-z0-9-]+:[0-9]{12}:function:[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_$-]{1,128})?$", var.function_arn))
    error_message = "function_arn must be a Lambda function ARN."
  }
}
variable "hosted" {
  type = object({
    function_name      = string
    backend            = string
    api_key_secret_arn = optional(string)
  })
  description = "A reference reviewer the deployment hosts (S11b): its function's name, its model backend and the API key's secret."
  default     = null
  validation {
    condition     = var.hosted == null || (can(regex("^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$", var.hosted.function_name)) && contains(["anthropic", "bedrock"], var.hosted.backend))
    error_message = "hosted needs a function name (64 characters at most) and backend anthropic or bedrock (claude-cli is test-only)."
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
variable "tags" {
  type        = map(string)
  description = "Tags for the hosted reviewer's verdict key."
  default     = {}
}
