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
variable "deletion_window_in_days" {
  type        = number
  description = "Days KMS waits before deleting a key scheduled for deletion."
  default     = 30
  validation {
    condition     = var.deletion_window_in_days >= 7 && var.deletion_window_in_days <= 30 && floor(var.deletion_window_in_days) == var.deletion_window_in_days
    error_message = "deletion_window_in_days must be an integer from 7 to 30."
  }
}
variable "decrypt_role_arns" {
  type        = list(string)
  description = "The roles that may decrypt (the runner's); when set, the key policy denies decrypt to every other principal."
  default     = []
  nullable    = false
}
variable "mac_role_arns" {
  type        = list(string)
  description = "The roles that may use the fingerprint key (the runner's); when set, the key policy denies it to every other principal."
  default     = []
  nullable    = false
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
variable "runner_role_suffixes" {
  type        = list(string)
  description = "The runner roles by name suffix (roles named <name>-<suffix> in this account, ecs-runner's job role is runner-job): they may decrypt and MAC, and when set the key policies deny it to every other principal."
  default     = []
  nullable    = false
  validation {
    condition     = alltrue([for suffix in var.runner_role_suffixes : can(regex("^[A-Za-z0-9+=,.@_-]{1,20}$", suffix))])
    error_message = "runner_role_suffixes are IAM role name parts of at most 20 characters."
  }
}
