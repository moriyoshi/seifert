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
variable "slot_roles" {
  type = map(object({
    principal_arns = list(string)
    policy_arns    = list(string)
  }))
  description = "Credential slot roles (assume mode) by slot id: the human principals allowed to assume each (Identity Center permission-set role ARNs or IAM user ARNs, wildcards allowed) and its managed policies. A registry slot's roleArn is the slot_role_arns output."
  default     = {}
  nullable    = false
  validation {
    condition     = alltrue([for id in keys(var.slot_roles) : can(regex("^[a-z][a-z0-9-]{0,31}$", id))])
    error_message = "slot_roles keys must be registry slot ids."
  }
  validation {
    condition = alltrue(flatten([for slot in values(var.slot_roles) : concat([length(slot.principal_arns) > 0], [
      for arn in slot.principal_arns : can(regex("^arn:aws(-cn|-us-gov)?:iam::[0-9]{12}:(role|user)/", arn)) && !strcontains(arn, ":role/seifert/") && !strcontains(arn, ":role/seifert-slots/") && !can(regex(":role/${var.deployment_name}-", arn))
    ])]))
    error_message = "Each slot role trusts at least one human principal (an IAM role or user ARN), never a role of Seifert's (<deployment>-*, /seifert/, /seifert-slots/)."
  }
}
