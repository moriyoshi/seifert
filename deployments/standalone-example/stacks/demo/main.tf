# The demo stack of the standalone example: no cloud resources, state in the standalone process's
# http backend (its services port, 8082 in the example deployment).
terraform {
  backend "http" {
    address        = "http://127.0.0.1:8082/_state/demo"
    lock_address   = "http://127.0.0.1:8082/_state/demo"
    unlock_address = "http://127.0.0.1:8082/_state/demo"
  }
}

variable "message" {
  type    = string
  default = "hello from the standalone example"
}

resource "terraform_data" "demo" {
  input = var.message
}

output "message" {
  value = terraform_data.demo.output
}
