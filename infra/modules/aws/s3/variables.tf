# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/s3/variables.tf
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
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
  validation {
    condition     = alltrue([for key in keys(var.tags) : length(key) > 0 && length(key) <= 128 && !startswith(lower(key), "aws:")])
    error_message = "Tag keys must be nonempty, at most 128 characters, and not start with aws:."
  }
}
variable "noncurrent_version_retention_days" {
  type = object({
    plans = optional(number, 1)
    jobs  = optional(number, 30)
  })
  description = "Days an overwritten or deleted object's previous version is kept, per prefix. Plan files hold sensitive values, so their old versions go quickly by default."
  default     = {}
  nullable    = false
  validation {
    condition     = alltrue([for days in values(var.noncurrent_version_retention_days) : days >= 1 && floor(days) == days])
    error_message = "Every noncurrent_version_retention_days entry must be a positive integer."
  }
}

variable "protection" {
  type        = string
  description = "Production prevents resource destruction; disposable permits teardown."
  default     = "production"
  validation {
    condition     = contains(["production", "disposable"], var.protection)
    error_message = "protection must be production or disposable."
  }
}
