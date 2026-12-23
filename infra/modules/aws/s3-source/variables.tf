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
variable "locations" {
  type = list(object({
    bucket = string
    prefix = string
  }))
  description = "The bucket prefixes stack archives may live under (the source-s3 selection's locations)."
  validation {
    condition     = length(var.locations) > 0 && alltrue([for l in var.locations : can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", l.bucket)) && can(regex("^([A-Za-z0-9!_.*'()-]+/)+$", l.prefix))])
    error_message = "Each location needs a dot-free bucket name and a non-empty key prefix ending in /."
  }
}
