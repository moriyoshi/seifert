# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/lambda-app/variables.tf
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
# Adapted to Seifert (S6c): errtraq's queue and cron triggers, bootstrap secret, image functions,
# function URLs, public URLs, auth and issuer configs, web UI shell, CDN and ALB inputs are gone.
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
  description = "Production keeps the stack registry objects when the module is destroyed; disposable deletes them."
  default     = "production"
  validation {
    condition     = contains(["production", "disposable"], var.protection)
    error_message = "protection must be production or disposable."
  }
}
variable "log_retention_days" {
  type        = number
  description = "CloudWatch log group retention in days."
  default     = 30
  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.log_retention_days)
    error_message = "log_retention_days must be a CloudWatch-supported retention period."
  }
}
variable "functions" {
  description = "The control plane's physical functions (api, steps, dashboard; never the runner, which the executors run): roles, the ZIP built by seifert build, scoped environment bindings and derived policies."
  type = map(object({
    roles        = list(string)
    http         = list(string)
    artifact     = string
    memory_mb    = number
    timeout_sec  = number
    architecture = string
    # Joins the VPC when vpc_subnet_ids and vpc_security_group_ids are set; false keeps it outside.
    vpc          = optional(bool, true)
    environment  = map(string)
    policies     = list(string)
    secret_reads = list(string)
  }))
  validation {
    condition = alltrue([for id, fn in var.functions :
      can(regex("^[a-zA-Z0-9_-]{1,23}$", id)) &&
      length(fn.roles) > 0 && alltrue([for role in fn.roles : contains(["api", "steps", "dashboard"], role)]) &&
      alltrue([for role in fn.http : contains(["api", "dashboard"], role) && contains(fn.roles, role)]) &&
      # The dashboard authenticates by proxy assertion and never shares a function with the API.
      (!contains(fn.roles, "dashboard") || length(fn.roles) == 1) &&
      fn.memory_mb >= 128 && fn.memory_mb <= 10240 && floor(fn.memory_mb) == fn.memory_mb &&
      fn.timeout_sec >= 1 && fn.timeout_sec <= 900 && floor(fn.timeout_sec) == fn.timeout_sec &&
      contains(["x86_64", "arm64"], fn.architecture) && length(fn.artifact) > 0 &&
      alltrue([for key in keys(fn.environment) : !contains(["SEIFERT_ROLES", "SEIFERT_REGISTRY", "SEIFERT_REGISTRY_SHA256"], key)]) &&
      alltrue([for secret in fn.secret_reads : can(regex("^arn:[^:]+:secretsmanager:[^:]+:[0-9]{12}:secret:.+", secret))])
    ])
    error_message = "Functions must hold api, steps or dashboard roles (the dashboard alone), with valid limits, an artifact, the module's environment names left free and Secrets Manager ARN read grants."
  }
  validation {
    condition     = alltrue([for role in ["api", "steps", "dashboard"] : length([for fn in values(var.functions) : fn if contains(fn.roles, role)]) <= 1])
    error_message = "Each role is held by at most one function."
  }
}
variable "json_environment" {
  type        = any
  description = "Structured environment values by function ID and variable name (the sources, executors and authentication settings), JSON-encoded into the function's environment."
  default     = {}
}
variable "registry" {
  type = object({
    file   = string
    bucket = string
  })
  description = "The compiled stack registry (seifert infra generate writes it next to the root) and the bucket it is delivered to: a content-addressed object registry/<sha256>.json that every function reads."
  default     = null
}
variable "api_throttle" {
  type = object({
    burst = optional(number, 50)
    rate  = optional(number, 20)
  })
  description = "The HTTP API's default route throttle (burst and requests per second)."
  default     = {}
  nullable    = false
}
variable "runtime" {
  type        = string
  description = "Lambda runtime compatible with the built handler."
  default     = "nodejs22.x"
  validation {
    condition     = contains(["nodejs22.x", "nodejs24.x"], var.runtime)
    error_message = "runtime must be nodejs22.x or nodejs24.x."
  }
}
variable "handler" {
  type        = string
  description = "Lambda handler exported by the artifact."
  default     = "index.handler"
  validation {
    condition     = can(regex("^[a-zA-Z0-9_./-]+$", var.handler))
    error_message = "handler must be a Lambda handler identifier."
  }
}
variable "vpc_subnet_ids" {
  type        = list(string)
  description = "Existing subnet IDs for Lambda VPC access; provide with security groups."
  default     = []
  validation {
    condition     = length(var.vpc_subnet_ids) <= 16 && alltrue([for id in var.vpc_subnet_ids : can(regex("^subnet-([a-f0-9]{8}|[a-f0-9]{17})$", id))])
    error_message = "Provide up to 16 valid subnet IDs."
  }
}
variable "vpc_security_group_ids" {
  type        = list(string)
  description = "Existing security group IDs for Lambda VPC access; provide with subnets."
  default     = []
  validation {
    condition     = length(var.vpc_security_group_ids) <= 5 && alltrue([for id in var.vpc_security_group_ids : can(regex("^sg-([a-f0-9]{8}|[a-f0-9]{17})$", id))])
    error_message = "Provide up to five valid security group IDs."
  }
}
variable "runner_base_role_arns" {
  type        = list(string)
  description = "The executors' base roles (S9): the runner's job role, <name>-runner-job, trusts them. Without any, no job role is created."
  default     = []
  nullable    = false
}
variable "runner_job_policies" {
  type        = list(string)
  description = "The runner role's derived policy documents (JSON), held by the job role."
  default     = []
  nullable    = false
}
variable "dashboard_alb" {
  type = object({
    listener_arn    = string
    host            = string
    priority        = number
    session_timeout = optional(number, 604800)
    forward_only    = optional(bool, false)
    auth = optional(object({
      cognito = optional(object({
        user_pool_arn = string
        client_id     = string
        domain        = string
      }))
      oidc = optional(object({
        issuer                 = string
        authorization_endpoint = string
        token_endpoint         = string
        user_info_endpoint     = string
        client_id              = string
        scope                  = optional(string, "openid")
      }))
    }))
  })
  validation {
    condition     = var.dashboard_alb == null || length([for fn in values(var.functions) : fn if contains(fn.http, "dashboard")]) == 1
    error_message = "dashboard_alb needs exactly one function serving the dashboard over HTTP."
  }
  description = "The dashboard function behind an existing ALB listener (S10, ../alb-lambda-target): sign-in at the load balancer (auth) or forward only (Verified Access in front of an internal ALB). Null exposes no dashboard."
  default     = null
}
variable "dashboard_oidc_client_secret" {
  type        = string
  description = "The OIDC client secret of dashboard_alb.auth.oidc (stored in Terraform state as part of the listener rule)."
  default     = null
  sensitive   = true
}
variable "reviewers" {
  description = "Hosted reference reviewers (S11b) by name: the function's name, the reviewer ZIP, its environment (strings; reviewer_json_environment holds the structured values), its policy and optional VPC attachment."
  type = map(object({
    function_name      = string
    artifact           = string
    memory_mb          = number
    timeout_sec        = number
    architecture       = string
    environment        = map(string)
    policy             = string
    subnet_ids         = optional(list(string), [])
    security_group_ids = optional(list(string), [])
  }))
  default = {}
}
variable "reviewer_json_environment" {
  type        = any
  description = "Structured environment values of the hosted reviewers by name and variable (Seifert's signer keys, the reference block), JSON-encoded into the function's environment."
  default     = {}
}
