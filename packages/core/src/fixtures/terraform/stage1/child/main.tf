variable "x" {
  type = string
}
resource "terraform_data" "inner" {
  input = var.x
}
resource "terraform_data" "unrelated" {
  input = "unrelated"
}
output "inner_id" {
  value = terraform_data.inner.id
}
