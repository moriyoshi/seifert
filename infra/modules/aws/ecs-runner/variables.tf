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
variable "protection" {
  type        = string
  description = "Production keeps the log group when the module is destroyed; disposable deletes it."
  default     = "production"
  validation {
    condition     = contains(["production", "disposable"], var.protection)
    error_message = "protection must be production or disposable."
  }
}
variable "vpc_id" {
  type        = string
  description = "The VPC of the runner's security group."
  validation {
    condition     = can(regex("^vpc-[0-9a-f]{8,17}$", var.vpc_id))
    error_message = "vpc_id must be a VPC ID."
  }
}
variable "subnet_ids" {
  type        = list(string)
  description = "Private subnets for runner tasks (no public IP is assigned: egress needs NAT or VPC endpoints)."
  validation {
    condition     = length(var.subnet_ids) > 0 && alltrue([for id in var.subnet_ids : can(regex("^subnet-[0-9a-f]{8,17}$", id))])
    error_message = "subnet_ids must be one or more subnet IDs."
  }
}
variable "image" {
  type        = string
  description = "The runner image, pinned by digest (the image seifert build's runner-image/ context builds)."
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.image))
    error_message = "image must be pinned by digest (<repository>@sha256:<64 hex>)."
  }
}
variable "cpu" {
  type        = number
  description = "Fargate CPU units."
  default     = 1024
  validation {
    condition     = contains([256, 512, 1024, 2048, 4096, 8192, 16384], var.cpu)
    error_message = "cpu must be a Fargate CPU size."
  }
}
variable "memory" {
  type        = number
  description = "Fargate memory (MiB); the adapter checks the CPU and memory combination."
  default     = 2048
}
variable "architecture" {
  type        = string
  description = "X86_64 or ARM64."
  default     = "X86_64"
  validation {
    condition     = contains(["X86_64", "ARM64"], var.architecture)
    error_message = "architecture must be X86_64 or ARM64."
  }
}
variable "ephemeral_storage_gib" {
  type        = number
  description = "Fargate ephemeral storage (the runner's /tmp), 21 to 200 GiB."
  default     = 21
  validation {
    condition     = var.ephemeral_storage_gib >= 21 && var.ephemeral_storage_gib <= 200 && floor(var.ephemeral_storage_gib) == var.ephemeral_storage_gib
    error_message = "ephemeral_storage_gib must be an integer from 21 to 200."
  }
}
variable "log_retention_days" {
  type        = number
  description = "Days the runner's (redacted) logs are kept."
  default     = 30
}
variable "job_role_policies" {
  type        = list(string)
  description = "The runner role's derived policy documents (JSON), held by the job role."
  default     = []
  nullable    = false
}
variable "environment" {
  type        = map(string)
  description = "Static runner settings (SEIFERT_* names); the job values are never among them (RunTask sets them per job) and SEIFERT_JOB_ROLE_ARN is the module's."
  default     = {}
  nullable    = false
  validation {
    condition     = alltrue([for key in keys(var.environment) : can(regex("^SEIFERT_[A-Z0-9_]+$", key)) && !contains(["SEIFERT_JOB_ID", "SEIFERT_STACK", "SEIFERT_PLAN_ID", "SEIFERT_JOB_ROLE_ARN"], key)])
    error_message = "environment keys must be SEIFERT_* names other than SEIFERT_JOB_ID, SEIFERT_STACK, SEIFERT_PLAN_ID and SEIFERT_JOB_ROLE_ARN."
  }
}
variable "states_run_task_template" {
  type        = string
  description = "The state machine's ecs:runTask.sync arguments (JSON) from the executor-ecs descriptor, with placeholders for the cluster ARN, the task definition family and the security group."
  default     = "{}"
  nullable    = false
  validation {
    condition     = can(jsondecode(var.states_run_task_template))
    error_message = "states_run_task_template must be JSON."
  }
}
variable "egress_cidr_blocks" {
  type        = list(string)
  description = "IPv4 ranges the runner may reach over HTTPS (AWS endpoints, GitHub); 0.0.0.0/0 by default, since a security group cannot name hosts."
  default     = ["0.0.0.0/0"]
  nullable    = false
  validation {
    condition     = alltrue([for cidr in var.egress_cidr_blocks : can(cidrhost(cidr, 0))])
    error_message = "egress_cidr_blocks must be IPv4 CIDR blocks."
  }
}
variable "egress_prefix_list_ids" {
  type        = list(string)
  description = "Managed prefix lists the runner may reach over HTTPS (for example the S3 gateway endpoint's com.amazonaws.<region>.s3)."
  default     = []
  nullable    = false
  validation {
    condition     = alltrue([for id in var.egress_prefix_list_ids : can(regex("^pl-[0-9a-f]{8,17}$", id))])
    error_message = "egress_prefix_list_ids must be prefix list IDs (pl-...)."
  }
}
