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
  description = "The VPC of the function's security group."
  validation {
    condition     = can(regex("^vpc-[0-9a-f]{8,17}$", var.vpc_id))
    error_message = "vpc_id must be a VPC ID."
  }
}
variable "subnet_ids" {
  type        = list(string)
  description = "Private subnets for the function (egress needs NAT or VPC endpoints)."
  validation {
    condition     = length(var.subnet_ids) > 0 && alltrue([for id in var.subnet_ids : can(regex("^subnet-[0-9a-f]{8,17}$", id))])
    error_message = "subnet_ids must be one or more subnet IDs."
  }
}
variable "image" {
  type        = string
  description = "The runner image in ECR, pinned by digest (Lambda runs container images from ECR only)."
  validation {
    condition     = can(regex("^[0-9]{12}\\.dkr\\.ecr\\.[a-z0-9-]+\\.amazonaws\\.com(\\.cn)?/[^@:]+@sha256:[0-9a-f]{64}$", var.image))
    error_message = "image must be an ECR image pinned by digest (<account>.dkr.ecr.<region>.amazonaws.com/<repository>@sha256:<64 hex>)."
  }
}
variable "memory_mib" {
  type        = number
  description = "The function's memory (MiB), 128 to 10240."
  default     = 2048
  validation {
    condition     = var.memory_mib >= 128 && var.memory_mib <= 10240 && floor(var.memory_mib) == var.memory_mib
    error_message = "memory_mib must be an integer from 128 to 10240."
  }
}
variable "architecture" {
  type        = string
  description = "x86_64 or arm64 (the image's)."
  default     = "x86_64"
  validation {
    condition     = contains(["x86_64", "arm64"], var.architecture)
    error_message = "architecture must be x86_64 or arm64."
  }
}
variable "ephemeral_storage_mib" {
  type        = number
  description = "The function's /tmp (MiB), the runner's work root: 1024 to 10240."
  default     = 4096
  validation {
    condition     = var.ephemeral_storage_mib >= 1024 && var.ephemeral_storage_mib <= 10240 && floor(var.ephemeral_storage_mib) == var.ephemeral_storage_mib
    error_message = "ephemeral_storage_mib must be an integer from 1024 to 10240."
  }
}
variable "timeout_sec" {
  type        = number
  description = "The function's timeout: the executor's longest job plus the exit grace, at most 900 s."
  default     = 900
  validation {
    condition     = var.timeout_sec >= 120 && var.timeout_sec <= 900 && floor(var.timeout_sec) == var.timeout_sec
    error_message = "timeout_sec must be an integer from 120 to 900."
  }
}
variable "reserved_concurrency" {
  type        = number
  description = "Concurrent invocations reserved for (and limited to) the runner; -1 for none."
  default     = -1
  nullable    = false
}
variable "log_retention_days" {
  type        = number
  description = "Days the runner's (redacted) logs are kept."
  default     = 30
}
variable "environment" {
  type        = map(string)
  description = "Static runner settings (SEIFERT_* names); the job values come in each invocation's payload and SEIFERT_JOB_ROLE_ARN is the module's."
  default     = {}
  nullable    = false
  validation {
    condition     = alltrue([for key in keys(var.environment) : can(regex("^SEIFERT_[A-Z0-9_]+$", key)) && !contains(["SEIFERT_JOB_ID", "SEIFERT_STACK", "SEIFERT_PLAN_ID", "SEIFERT_JOB_ROLE_ARN", "SEIFERT_BASE_CREDENTIALS_FILE"], key)])
    error_message = "environment keys must be SEIFERT_* names other than SEIFERT_JOB_ID, SEIFERT_STACK, SEIFERT_PLAN_ID, SEIFERT_JOB_ROLE_ARN and SEIFERT_BASE_CREDENTIALS_FILE."
  }
}
variable "states_invoke_template" {
  type        = string
  description = "The state machine's lambda:invoke arguments (JSON) from the executor-lambda descriptor, with a placeholder for the function's ARN."
  default     = "{}"
  nullable    = false
  validation {
    condition     = can(jsondecode(var.states_invoke_template))
    error_message = "states_invoke_template must be JSON."
  }
}
variable "egress_cidr_blocks" {
  type        = list(string)
  description = "IPv4 ranges the runner may reach over HTTPS; 0.0.0.0/0 by default, since a security group cannot name hosts."
  default     = ["0.0.0.0/0"]
  nullable    = false
  validation {
    condition     = alltrue([for cidr in var.egress_cidr_blocks : can(cidrhost(cidr, 0))])
    error_message = "egress_cidr_blocks must be IPv4 CIDR blocks."
  }
}
variable "egress_prefix_list_ids" {
  type        = list(string)
  description = "Managed prefix lists the runner may reach over HTTPS (for example the S3 gateway endpoint's)."
  default     = []
  nullable    = false
  validation {
    condition     = alltrue([for id in var.egress_prefix_list_ids : can(regex("^pl-[0-9a-f]{8,17}$", id))])
    error_message = "egress_prefix_list_ids must be prefix list IDs (pl-...)."
  }
}
