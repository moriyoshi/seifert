mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
}
variables {
  name = "example"
}
run "locks_every_object_in_compliance_mode_for_production" {
  command = apply
  assert {
    condition     = aws_s3_bucket.this.object_lock_enabled && aws_s3_bucket.this.bucket == "example-audit" && !aws_s3_bucket.this.force_destroy
    error_message = "The bucket is created with Object Lock and is never emptied by Terraform in production."
  }
  assert {
    condition     = aws_s3_bucket_versioning.this.versioning_configuration[0].status == "Enabled"
    error_message = "Object Lock needs versioning."
  }
  assert {
    condition     = aws_s3_bucket_object_lock_configuration.this.rule[0].default_retention[0].mode == "COMPLIANCE" && aws_s3_bucket_object_lock_configuration.this.rule[0].default_retention[0].days == 365
    error_message = "Production locks objects in COMPLIANCE mode for 365 days by default."
  }
  assert {
    condition     = aws_s3_bucket_public_access_block.this.block_public_policy && aws_s3_bucket_public_access_block.this.restrict_public_buckets
    error_message = "The archive is never public."
  }
}
run "export_may_only_put_under_its_prefixes" {
  command = apply
  assert {
    condition     = jsondecode(output.policies.export.primary).Statement[0].Action == ["s3:PutObject"] && jsondecode(output.policies.export.primary).Statement[0].Resource == ["arn:aws:s3:::example-audit/audit/*", "arn:aws:s3:::example-audit/decisions/*"]
    error_message = "export is PutObject under audit/ and decisions/ only: no delete, no retention change."
  }
  assert {
    condition     = length(regexall("Delete|Retention|LegalHold|Bypass", output.policies.export.primary)) == 0
    error_message = "No Seifert role may delete, unlock or bypass the retention."
  }
}
run "disposable_deployments_lock_in_governance_mode" {
  command = apply
  variables {
    protection     = "disposable"
    retention_days = 1
  }
  assert {
    condition     = aws_s3_bucket_object_lock_configuration.this.rule[0].default_retention[0].mode == "GOVERNANCE" && aws_s3_bucket.this.force_destroy
    error_message = "A disposable deployment locks in GOVERNANCE mode and may be emptied."
  }
}
