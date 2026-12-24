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
variable "protection" {
  type        = string
  description = "production keeps the secret recoverable for 30 days after deletion; disposable deletes it at once."
  default     = "production"
  validation {
    condition     = contains(["production", "disposable"], var.protection)
    error_message = "protection must be production or disposable."
  }
}
variable "secret_suffix" {
  type        = string
  description = "The secret's name after <name>-: one per GitHub App (the source's and the notifier's)."
  default     = "github-app-private-key"
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{0,63}$", var.secret_suffix))
    error_message = "secret_suffix must be lowercase letters, digits or hyphens."
  }
}
