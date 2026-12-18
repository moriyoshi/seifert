# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/alb-lambda-target/versions.tf
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
terraform {
  required_version = ">= 1.9.0, < 2.0.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.32.1, < 7.0"
    }
  }
}
