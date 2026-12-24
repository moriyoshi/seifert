# The `vault-kms` adapter's keys (ARCHITECTURE.md, "Ports" and "Approver-supplied credentials").
#
# - `this`: a symmetric ENCRYPT_DECRYPT key for short-lived secrets (GitHub installation tokens,
#   approver credentials), always under an encryption context that carries `jobId` and `purpose`.
# - `mac`: an HMAC_256 GENERATE_VERIFY_MAC key, the deployment's fingerprint key. It never leaves
#   KMS; the runner MACs plan digests with GenerateMac.
#
# The key policies enable IAM policies in the account (the derived grants below), and deny on top
# of them what no identity policy may widen: decrypting unless the context's `jobId` is the
# caller's own `seifert:job` tag or, for lent credentials (`purpose` `credentials`, S8), the
# context's `planId` is the caller's own `seifert:plan` tag (credentials are lent per plan and
# encrypted under the plan job's ID, before the apply job exists), and (when the role lists are
# given) decrypting or MACing by any other role. So the API can encrypt but never decrypt,
# whatever else it is granted.
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
locals {
  # The runner roles by name (`<name>-<suffix>` in this account): ecs-runner's job role is
  # `<name>-runner-job`. By name, because the job role holds this module's policies.
  runner_role_arns = [for suffix in var.runner_role_suffixes : "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:role/${var.name}-${suffix}"]
  decrypt_roles    = concat(var.decrypt_role_arns, local.runner_role_arns)
  mac_roles        = concat(var.mac_role_arns, local.runner_role_arns)
  account_root     = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root"
  job_tag          = "$${aws:PrincipalTag/seifert:job}"
  plan_tag         = "$${aws:PrincipalTag/seifert:plan}"
  context_keys     = ["jobId", "purpose", "planId", "slot", "principal"]
  enable_iam = {
    Sid    = "EnableIamPolicies", Effect = "Allow", Principal = { AWS = local.account_root },
    Action = "kms:*", Resource = "*"
  }
  decrypt_guards = concat(
    [
      {
        Sid       = "DenyDecryptWithoutJobTag", Effect = "Deny", Principal = "*", Action = "kms:Decrypt", Resource = "*",
        Condition = { Null = { "aws:PrincipalTag/seifert:job" = "true" } }
      },
      {
        Sid       = "DenyDecryptWithoutPlanTag", Effect = "Deny", Principal = "*", Action = "kms:Decrypt", Resource = "*",
        Condition = { Null = { "aws:PrincipalTag/seifert:plan" = "true" } }
      },
      # Allowed: the caller's own job, or lent credentials of the caller's own plan.
      {
        Sid       = "DenyDecryptOfOtherJobs", Effect = "Deny", Principal = "*", Action = "kms:Decrypt", Resource = "*",
        Condition = { StringNotEquals = { "kms:EncryptionContext:jobId" = local.job_tag, "kms:EncryptionContext:planId" = local.plan_tag } }
      },
      {
        Sid       = "DenyDecryptOfOtherJobsSecrets", Effect = "Deny", Principal = "*", Action = "kms:Decrypt", Resource = "*",
        Condition = { StringNotEquals = { "kms:EncryptionContext:jobId" = local.job_tag, "kms:EncryptionContext:purpose" = "credentials" } }
      },
    ],
    length(local.decrypt_roles) == 0 ? [] : [{
      Sid       = "DenyDecryptByOtherRoles", Effect = "Deny", Principal = "*", Action = "kms:Decrypt", Resource = "*",
      Condition = { ArnNotLike = { "aws:PrincipalArn" = local.decrypt_roles } }
    }],
  )
  mac_guards = length(local.mac_roles) == 0 ? [] : [{
    Sid       = "DenyMacByOtherRoles", Effect = "Deny", Principal = "*", Action = ["kms:GenerateMac", "kms:VerifyMac"], Resource = "*",
    Condition = { ArnNotLike = { "aws:PrincipalArn" = local.mac_roles } }
  }]
}
resource "aws_kms_key" "this" {
  description             = "Seifert ${var.name} vault (short-lived secrets)"
  key_usage               = "ENCRYPT_DECRYPT"
  deletion_window_in_days = var.deletion_window_in_days
  enable_key_rotation     = true
  policy                  = jsonencode({ Version = "2012-10-17", Statement = concat([local.enable_iam], local.decrypt_guards) })
  tags                    = var.tags
}
resource "aws_kms_alias" "this" {
  name          = "alias/${var.name}-vault"
  target_key_id = aws_kms_key.this.key_id
}
resource "aws_kms_key" "mac" {
  description              = "Seifert ${var.name} fingerprint key (HMAC_256)"
  key_usage                = "GENERATE_VERIFY_MAC"
  customer_master_key_spec = "HMAC_256"
  deletion_window_in_days  = var.deletion_window_in_days
  policy                   = jsonencode({ Version = "2012-10-17", Statement = concat([local.enable_iam], local.mac_guards) })
  tags                     = var.tags
}
resource "aws_kms_alias" "mac" {
  name          = "alias/${var.name}-fingerprint"
  target_key_id = aws_kms_key.mac.key_id
}
# Production keys cannot be scheduled for deletion by a plan: as in the dynamodb module, the guard
# owns no real object and must be removed from state before switching to `disposable`.
resource "terraform_data" "production_guard" {
  count      = var.protection == "production" ? 1 : 0
  depends_on = [aws_kms_key.this, aws_kms_key.mac]
  lifecycle { prevent_destroy = true }
}
locals {
  policies = {
    # api, dashboard, steps: encrypt only, always with a jobId and a known purpose, never with an
    # unknown context key (the api encrypts lent credentials, S8).
    encrypt = {
      primary = jsonencode({ Version = "2012-10-17", Statement = [{
        Effect = "Allow", Action = ["kms:Encrypt"], Resource = aws_kms_key.this.arn,
        Condition = {
          Null                        = { "kms:EncryptionContext:jobId" = "false" }
          "ForAllValues:StringEquals" = { "kms:EncryptionContextKeys" = local.context_keys }
          StringEquals                = { "kms:EncryptionAlgorithm" = "SYMMETRIC_DEFAULT", "kms:EncryptionContext:purpose" = ["source-token", "credentials"] }
        }
      }] })
    }
    # runner: its own job's secrets, and the credentials lent to its own plan.
    decrypt = {
      primary = jsonencode({ Version = "2012-10-17", Statement = [
        {
          Effect = "Allow", Action = ["kms:Decrypt"], Resource = aws_kms_key.this.arn,
          Condition = {
            Null         = { "aws:PrincipalTag/seifert:job" = "false" }
            StringEquals = { "kms:EncryptionContext:jobId" = local.job_tag }
          }
        },
        {
          Effect = "Allow", Action = ["kms:Decrypt"], Resource = aws_kms_key.this.arn,
          Condition = {
            Null         = { "aws:PrincipalTag/seifert:plan" = "false" }
            StringEquals = { "kms:EncryptionContext:planId" = local.plan_tag, "kms:EncryptionContext:purpose" = "credentials" }
          }
        },
      ] })
    }
    # runner: the fingerprint key, HMAC-SHA-256 only.
    mac = {
      primary = jsonencode({ Version = "2012-10-17", Statement = [{
        Effect    = "Allow", Action = ["kms:GenerateMac"], Resource = aws_kms_key.mac.arn,
        Condition = { StringEquals = { "kms:MacAlgorithm" = "HMAC_SHA_256" } }
      }] })
    }
  }
}
