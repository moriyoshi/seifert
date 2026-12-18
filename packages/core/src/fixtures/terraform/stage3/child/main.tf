variable "x" {
  type = string
}
resource "terraform_data" "inner" {
  input = var.x
}
resource "terraform_data" "unrelated" {
  input = "unrelated2"
}
output "inner_id" {
  value = terraform_data.inner.id
}
resource "terraform_data" "late" {
  input = "late"
  provisioner "local-exec" {
    command = "echo late"
  }
}
