variable "key_secret_arn" {
  type        = string
  description = "Full ARN (with its random suffix) of the Secrets Manager secret holding the HMAC key."
  validation {
    condition     = can(regex("^arn:aws(-cn|-us-gov)?:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]{1,512}$", var.key_secret_arn))
    error_message = "key_secret_arn must be a Secrets Manager secret ARN."
  }
}
