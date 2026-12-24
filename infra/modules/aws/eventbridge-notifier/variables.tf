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
variable "bus_name" {
  type        = string
  description = "An existing event bus to publish to (default for the account's default bus); null creates <name>-events."
  default     = null
}
variable "event_source" {
  type        = string
  description = "The events' Source; the publish policy allows only this one."
  default     = "seifert"
  validation {
    condition     = can(regex("^[A-Za-z0-9._-]{1,256}$", var.event_source))
    error_message = "event_source must be 1-256 letters, digits, dots, underscores or hyphens."
  }
}
