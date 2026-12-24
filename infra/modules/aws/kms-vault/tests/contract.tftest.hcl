mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
}
run "keys_and_policies" {
  state_key = "production"
  command   = apply
  variables {
    name = "example"
    tags = { app = "seifert" }
  }
  assert {
    condition     = aws_kms_key.this.key_usage == "ENCRYPT_DECRYPT" && aws_kms_key.this.enable_key_rotation && aws_kms_key.mac.key_usage == "GENERATE_VERIFY_MAC" && aws_kms_key.mac.customer_master_key_spec == "HMAC_256"
    error_message = "A rotated symmetric key and an HMAC_256 key."
  }
  assert {
    condition     = aws_kms_alias.this.name == "alias/example-vault" && aws_kms_alias.mac.name == "alias/example-fingerprint" && aws_kms_key.this.deletion_window_in_days == 30 && aws_kms_key.mac.tags["app"] == "seifert" && length(terraform_data.production_guard) == 1
    error_message = "Aliases, the longest deletion window, tags and the production guard."
  }
  assert {
    condition = jsonencode(jsondecode(output.policies.encrypt.primary)) == jsonencode({ Version = "2012-10-17", Statement = [{
      Effect = "Allow", Action = ["kms:Encrypt"], Resource = aws_kms_key.this.arn,
      Condition = {
        Null                        = { "kms:EncryptionContext:jobId" = "false" }
        "ForAllValues:StringEquals" = { "kms:EncryptionContextKeys" = ["jobId", "purpose", "planId", "slot", "principal"] }
        StringEquals                = { "kms:EncryptionAlgorithm" = "SYMMETRIC_DEFAULT", "kms:EncryptionContext:purpose" = ["source-token", "credentials"] }
      }
    }] })
    error_message = "encrypt: Encrypt only, with a jobId, a known purpose and known context keys."
  }
  assert {
    condition = jsonencode(jsondecode(output.policies.decrypt.primary)) == jsonencode({ Version = "2012-10-17", Statement = [
      {
        Effect = "Allow", Action = ["kms:Decrypt"], Resource = aws_kms_key.this.arn,
        Condition = {
          Null         = { "aws:PrincipalTag/seifert:job" = "false" }
          StringEquals = { "kms:EncryptionContext:jobId" = "$${aws:PrincipalTag/seifert:job}" }
        }
      },
      {
        Effect = "Allow", Action = ["kms:Decrypt"], Resource = aws_kms_key.this.arn,
        Condition = {
          Null         = { "aws:PrincipalTag/seifert:plan" = "false" }
          StringEquals = { "kms:EncryptionContext:planId" = "$${aws:PrincipalTag/seifert:plan}", "kms:EncryptionContext:purpose" = "credentials" }
        }
      },
    ] })
    error_message = "decrypt: the caller's own job's secrets, and the credentials lent to its own plan."
  }
  assert {
    condition     = jsonencode(jsondecode(output.policies.mac.primary)) == jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["kms:GenerateMac"], Resource = aws_kms_key.mac.arn, Condition = { StringEquals = { "kms:MacAlgorithm" = "HMAC_SHA_256" } } }] })
    error_message = "mac: GenerateMac with HMAC_SHA_256 on the HMAC key only."
  }
  assert {
    condition     = toset(keys(output.policies)) == toset(["encrypt", "decrypt", "mac"]) && output.key_arn == aws_kms_key.this.arn && output.mac_key_arn == aws_kms_key.mac.arn
    error_message = "Output shapes must match the descriptor."
  }
  assert {
    condition     = [for s in jsondecode(aws_kms_key.this.policy).Statement : s.Sid] == ["EnableIamPolicies", "DenyDecryptWithoutJobTag", "DenyDecryptWithoutPlanTag", "DenyDecryptOfOtherJobs", "DenyDecryptOfOtherJobsSecrets"] && one([for s in jsondecode(aws_kms_key.this.policy).Statement : s.Condition if s.Sid == "DenyDecryptOfOtherJobs"]) == { StringNotEquals = { "kms:EncryptionContext:jobId" = "$${aws:PrincipalTag/seifert:job}", "kms:EncryptionContext:planId" = "$${aws:PrincipalTag/seifert:plan}" } } && one([for s in jsondecode(aws_kms_key.this.policy).Statement : s.Condition if s.Sid == "DenyDecryptOfOtherJobsSecrets"]) == { StringNotEquals = { "kms:EncryptionContext:jobId" = "$${aws:PrincipalTag/seifert:job}", "kms:EncryptionContext:purpose" = "credentials" } } && one([for s in jsondecode(aws_kms_key.this.policy).Statement : s.Principal if s.Sid == "EnableIamPolicies"]) == { AWS = "arn:aws:iam::111111111111:root" }
    error_message = "The vault key policy denies every decrypt but the caller's own job's, or (lent credentials) its own plan's."
  }
  assert {
    condition     = [for s in jsondecode(aws_kms_key.mac.policy).Statement : s.Sid] == ["EnableIamPolicies"]
    error_message = "Without role lists the HMAC key policy only enables IAM policies."
  }
}
run "role_lists_restrict_decrypt_and_mac" {
  state_key = "disposable"
  command   = apply
  variables {
    name              = "example"
    decrypt_role_arns = ["arn:aws:iam::111111111111:role/example-runner"]
    mac_role_arns     = ["arn:aws:iam::111111111111:role/example-runner"]
    protection        = "disposable"
  }
  assert {
    condition     = one([for s in jsondecode(aws_kms_key.this.policy).Statement : s.Condition if s.Sid == "DenyDecryptByOtherRoles"]) == { ArnNotLike = { "aws:PrincipalArn" = ["arn:aws:iam::111111111111:role/example-runner"] } } && one([for s in jsondecode(aws_kms_key.mac.policy).Statement : s.Action if s.Sid == "DenyMacByOtherRoles"]) == ["kms:GenerateMac", "kms:VerifyMac"]
    error_message = "With role lists, other principals are denied decrypt and MAC."
  }
  assert {
    condition     = length(terraform_data.production_guard) == 0
    error_message = "Disposable keys have no guard."
  }
}
run "runner_role_by_name" {
  state_key = "by-name"
  command   = apply
  variables {
    name                 = "example"
    runner_role_suffixes = ["runner-job"]
    protection           = "disposable"
  }
  assert {
    condition     = one([for s in jsondecode(aws_kms_key.this.policy).Statement : s.Condition if s.Sid == "DenyDecryptByOtherRoles"]) == { ArnNotLike = { "aws:PrincipalArn" = ["arn:aws:iam::111111111111:role/example-runner-job"] } } && one([for s in jsondecode(aws_kms_key.mac.policy).Statement : s.Condition if s.Sid == "DenyMacByOtherRoles"]) == { ArnNotLike = { "aws:PrincipalArn" = ["arn:aws:iam::111111111111:role/example-runner-job"] } }
    error_message = "The runner's job role, named by the ecs-runner convention, is the only one that may decrypt and MAC."
  }
}
run "reject_bad_role_suffix" {
  command = plan
  variables {
    name                 = "example"
    runner_role_suffixes = ["runner/job"]
  }
  expect_failures = [var.runner_role_suffixes]
}
run "reject_bad_deletion_window" {
  command = plan
  variables {
    name                    = "example"
    deletion_window_in_days = 5
  }
  expect_failures = [var.deletion_window_in_days]
}
