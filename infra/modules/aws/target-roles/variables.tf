variable "deployment_name" {
  type        = string
  description = "The Seifert deployment whose runners use these roles: the roles live at the path /seifert/<deployment_name>/ and trust its runner job role, <deployment_name>-runner-job."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,31}$", var.deployment_name))
    error_message = "deployment_name must be a Seifert deployment name (lowercase, at most 32 characters)."
  }
}
variable "control_account_id" {
  type        = string
  description = "The account Seifert's control plane (and the runner's job role) is deployed in."
  validation {
    condition     = can(regex("^[0-9]{12}$", var.control_account_id))
    error_message = "control_account_id must be a 12-digit account ID."
  }
}
variable "tags" {
  type        = map(string)
  description = "Tags applied to supported resources."
  default     = {}
}
variable "stacks" {
  type        = list(string)
  description = "The registry stacks allowed to use these roles (their seifert:stack session tag); empty allows every stack of the deployment."
  default     = []
  nullable    = false
  validation {
    condition     = alltrue([for stack in var.stacks : can(regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$", stack))])
    error_message = "stacks must be registry stack names."
  }
}
variable "plan_policy_arns" {
  type        = list(string)
  description = "Managed policies of the read-only plan role (planAccess.roleArn)."
  default     = ["arn:aws:iam::aws:policy/ReadOnlyAccess"]
  nullable    = false
}
variable "target_policy_arns" {
  type        = list(string)
  description = "Managed policies of the target role (target.roleArn) that applies run with; empty creates no target role (every apply then needs a credential slot, S8)."
  default     = []
  nullable    = false
}
variable "slot_principal_arns" {
  type        = list(string)
  description = "Human principals (for example Identity Center permission-set roles, wildcards allowed) a credential slot role may trust; only rendered as the slot_trust_policy output."
  default     = []
  nullable    = false
}
