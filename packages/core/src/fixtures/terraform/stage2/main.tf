resource "terraform_data" "web" {
  input            = "web"
  triggers_replace = ["v2"]
  provisioner "local-exec" {
    command = "echo web"
  }
}
resource "terraform_data" "remote" {
  input = "remote"
  connection {
    type = "ssh"
    host = "127.0.0.1"
    user = "nobody"
  }
  provisioner "remote-exec" {
    inline = ["true"]
  }
}
resource "terraform_data" "copy" {
  input = "copy"
  connection {
    type = "ssh"
    host = "127.0.0.1"
    user = "nobody"
  }
  provisioner "file" {
    content     = "x"
    destination = "/tmp/x"
  }
}
resource "terraform_data" "counted" {
  count = 1
  input = "counted-${count.index}"
  provisioner "local-exec" {
    when    = destroy
    command = "echo bye"
  }
}
resource "terraform_data" "each" {
  for_each = toset(["a", "b", "c"])
  input    = each.key
  provisioner "local-exec" {
    command = "echo ${each.key}"
  }
}
removed {
  from = terraform_data.gone
  lifecycle {
    destroy = true
  }
  provisioner "local-exec" {
    when    = destroy
    command = "echo removed"
  }
}
resource "terraform_data" "plain" {
  input = "plain"
}
resource "terraform_data" "dependent" {
  input = terraform_data.web.output
}
resource "terraform_data" "sensitive" {
  input = sensitive("s3cret")
}
module "child" {
  source = "./child"
  x      = terraform_data.web.id
}
