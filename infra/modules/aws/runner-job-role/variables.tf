variable "name" {
  type        = string
  description = "Deployment name: the role is <name>-runner-job and assumes roles at /seifert/<name>/."
  validation {
    condition     = can(regex("^[a-zA-Z0-9][a-zA-Z0-9-]{0,39}$", var.name))
    error_message = "name must contain 1-40 letters, digits, or hyphens and start with a letter or digit."
  }
}
variable "tags" {
  type        = map(string)
  description = "Tags applied to the role."
  default     = {}
}
variable "base_role_arns" {
  type        = list(string)
  description = "The executors' base roles (the ECS task role, the Lambda function's role): the only principals the job role trusts."
  validation {
    condition     = length(var.base_role_arns) > 0 && alltrue([for arn in var.base_role_arns : can(regex("^arn:aws(-cn|-us-gov)?:iam::[0-9]{12}:role/", arn))])
    error_message = "base_role_arns must be one or more IAM role ARNs."
  }
}
variable "policies" {
  type        = list(string)
  description = "The runner role's derived policy documents (JSON)."
  default     = []
  nullable    = false
}
