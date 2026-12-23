# The deployment default allow-list's providers (ARCHITECTURE.md, "Provider allow-list"), for the
# runner image's mirror. Lock it for the image's platforms before building the image:
#   terraform providers lock -platform=linux_amd64 -platform=linux_arm64
# TODO(S6): generate the provider sets (and their lock files) from the union of every stack's
# allow-list instead of keeping this one by hand.
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
    random = {
      source = "hashicorp/random"
    }
    time = {
      source = "hashicorp/time"
    }
    tls = {
      source = "hashicorp/tls"
    }
  }
}
