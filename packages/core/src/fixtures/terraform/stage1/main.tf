resource "terraform_data" "web" {
  input            = "web"
  triggers_replace = ["v1"]
}
resource "terraform_data" "copy" {
  input = "copy"
}
resource "terraform_data" "counted" {
  count = 2
  input = "counted-${count.index}"
}
resource "terraform_data" "each" {
  for_each = toset(["a", "b"])
  input    = each.key
}
resource "terraform_data" "gone" {
  input = "gone"
}
resource "terraform_data" "plain" {
  input = "plain"
}
resource "terraform_data" "dependent" {
  input = terraform_data.web.output
}
module "child" {
  source = "./child"
  x      = terraform_data.web.id
}
