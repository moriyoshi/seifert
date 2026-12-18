# Plan JSON fixtures

Real `terraform show -json` output from Terraform 1.15.8 (plan format 1.2), produced offline with the built-in
`terraform_data` resource only. The `timestamp` field is removed; nothing else is edited.

| Fixture | Configuration | State |
|---|---|---|
| `plan-initial.json` | `terraform/stage2` | empty |
| `plan-removed-block.json` | `terraform/stage2` (has a `removed` block with a destroy-time provisioner) | `terraform/stage1` applied |
| `plan-exclusion.json` | `terraform/stage3` | `terraform/stage1` applied |
| `plan-exclusion-targeted.json` | `terraform/stage3`, `-target` = `terraform_data.sensitive`, `terraform_data.plain`, `module.child.terraform_data.unrelated` | `terraform/stage1` applied |
| `plan-exclusion-slipped.json` | `terraform/stage3`, `-target` = `terraform_data.sensitive`, `terraform_data.dependent` | `terraform/stage1` applied |

To regenerate, copy the stage directories to a scratch location (for example `.agents-workspace/tmp`), run
`terraform init` and `terraform apply -auto-approve` in a copy of `stage1`, copy its `terraform.tfstate` into a copy of
the target stage, then `terraform plan -out=p.bin` (with the targets above where listed) and
`terraform show -json p.bin`. Never apply `stage2` or `stage3`: they contain provisioners.
