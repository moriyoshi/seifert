# The `reviewer-lambda` adapter (ARCHITECTURE.md, "Managed reviewers (S11a)"): the `invoke` policy
# for the roles that call a managed reviewer function (the requirement row `reviewer steps invoke`).
# `lambda:InvokeFunction` on that function only: on the named qualifier when the ARN has one, else
# on the function and its versions and aliases (Seifert invokes it asynchronously). With
# `auth: hmac`, `secretsmanager:GetSecretValue` on the shared key's secret too. The operator's
# function is not created here.
#
# A hosted reference reviewer (`hosted`, S11b, "The reference reviewer (S11b)"): the function is
# `hosted.function_name`, created by the platform's `lambda-app` through `../reference-reviewer`; its
# ARN is computed here from the name, so this module depends on no function. Its verdict key is made
# here (KMS ECC_NIST_P256, SIGN_VERIFY: the private half never leaves KMS) and its public half is
# output as a JWK set (`verdict_jwks`, the api's keys for this reviewer), cut out of the base64 SPKI
# as `kms-signing-key` does. `function_policy` is the function's own: kms:Sign and kms:GetPublicKey
# on that key, GetSecretValue on the API key's and the HMAC key's secrets, and Bedrock inference.
data "aws_partition" "current" {}
data "aws_region" "current" {}
data "aws_caller_identity" "current" {}
locals {
  hosted       = var.hosted != null
  function_arn = local.hosted ? "arn:${data.aws_partition.current.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.hosted.function_name}" : var.function_arn
  qualified    = length(split(":", local.function_arn)) == 8
  resources    = local.qualified ? [local.function_arn] : [local.function_arn, "${local.function_arn}:*"]
  invoke = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{ Effect = "Allow", Action = ["lambda:InvokeFunction"], Resource = local.resources }],
      var.key_secret_arn == null ? [] : [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = var.key_secret_arn }],
    )
  })
  policies = {
    invoke = { primary = local.invoke }
  }
}

resource "aws_kms_key" "verdict" {
  count                    = local.hosted ? 1 : 0
  description              = "Seifert reference reviewer ${var.hosted.function_name} verdict signing key (ES256)"
  key_usage                = "SIGN_VERIFY"
  customer_master_key_spec = "ECC_NIST_P256"
  deletion_window_in_days  = 30
  tags                     = var.tags
}
resource "aws_kms_alias" "verdict" {
  count         = local.hosted ? 1 : 0
  name          = "alias/${var.hosted.function_name}-verdicts"
  target_key_id = aws_kms_key.verdict[0].key_id
}
# The JWK extraction below is copied from `kms-signing-key`, itself forked from errtraq
# (https://github.com/moriyoshi/errtraq) infra/modules/aws/kms-signing-key/main.tf at
# 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
data "aws_kms_public_key" "verdict" {
  count  = local.hosted ? 1 : 0
  key_id = aws_kms_key.verdict[0].key_id
}
locals {
  b64       = split("", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")
  b64url    = split("", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
  spki      = local.hosted ? replace(replace(data.aws_kms_public_key.verdict[0].public_key, "-----BEGIN PUBLIC KEY-----", ""), "-----END PUBLIC KEY-----", "") : ""
  spki_text = join("", split("\n", trimspace(local.spki)))
  spki_ok   = length(local.spki_text) == 124 && substr(local.spki_text, 0, 36) == "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE" && substr(local.spki_text, 122, 2) == "=="
  sextets   = local.spki_ok ? [for c in slice(split("", local.spki_text), 0, 122) : index(local.b64, c)] : []
  jwk_x     = local.spki_ok ? join("", concat([for i in range(36, 78) : local.b64url[local.sextets[i]]], [local.b64url[local.sextets[78] - local.sextets[78] % 4]])) : ""
  jwk_y     = local.spki_ok ? join("", [for j in range(0, 43) : local.b64url[(local.sextets[78 + j] % 4) * 16 + floor(local.sextets[79 + j] / 4)]]) : ""
  jwk_kid   = local.spki_ok ? trimsuffix(replace(replace(base64sha256("{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"${local.jwk_x}\",\"y\":\"${local.jwk_y}\"}"), "+", "-"), "/", "_"), "=") : ""
  verdict_jwks = local.hosted ? {
    keys = [{ kty = "EC", crv = "P-256", x = local.jwk_x, y = local.jwk_y, kid = local.jwk_kid, alg = "ES256", use = "sig" }]
  } : null
  function_policy = local.hosted ? jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{ Effect = "Allow", Action = ["kms:Sign", "kms:GetPublicKey"], Resource = aws_kms_key.verdict[0].arn }],
      var.key_secret_arn == null ? [] : [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = var.key_secret_arn }],
      var.hosted.api_key_secret_arn == null ? [] : [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = var.hosted.api_key_secret_arn }],
      # Claude in Amazon Bedrock (the bedrock-mantle Messages endpoint). Not verified: the action is
      # documented, its resource ARN format is not, so it is not narrowed (TODO.md).
      var.hosted.backend == "bedrock" ? [{ Effect = "Allow", Action = ["bedrock-mantle:CreateInference"], Resource = "*" }] : [],
    )
  }) : null
}
resource "terraform_data" "verdict_key_shape" {
  count = local.hosted ? 1 : 0
  lifecycle {
    precondition {
      condition     = local.spki_ok
      error_message = "The verdict key's public half is not an uncompressed P-256 SubjectPublicKeyInfo."
    }
  }
}
resource "terraform_data" "one_function" {
  lifecycle {
    precondition {
      condition     = (var.function_arn == null) != (var.hosted == null)
      error_message = "Give exactly one of function_arn (the operator's function) and hosted (a reference reviewer)."
    }
  }
}
