variable "name" {
  type        = string
  description = "Deployment name used as the resource name prefix."
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{0,39}$", var.name))
    error_message = "name must contain 1-40 lowercase letters, digits, or hyphens (it is part of a bucket name)."
  }
}
variable "tags" {
  type        = map(string)
  description = "Tags applied to supported resources."
  default     = {}
}
variable "protection" {
  type        = string
  description = "production locks objects in COMPLIANCE mode by default; disposable in GOVERNANCE mode and lets Terraform empty the bucket."
  default     = "production"
  validation {
    condition     = contains(["production", "disposable"], var.protection)
    error_message = "protection must be production or disposable."
  }
}
variable "retention_mode" {
  type        = string
  description = "Object Lock default retention mode; null derives it from protection."
  default     = null
  validation {
    condition     = var.retention_mode == null || contains(["COMPLIANCE", "GOVERNANCE"], coalesce(var.retention_mode, "COMPLIANCE"))
    error_message = "retention_mode must be COMPLIANCE or GOVERNANCE."
  }
}
variable "retention_days" {
  type        = number
  description = "Days every exported object stays locked."
  default     = 365
  validation {
    condition     = var.retention_days >= 1 && var.retention_days <= 36500 && floor(var.retention_days) == var.retention_days
    error_message = "retention_days must be a whole number from 1 to 36500."
  }
}
