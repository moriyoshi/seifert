mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
}
variables {
  name      = "example"
  locations = [{ bucket = "infra-src", prefix = "stacks/" }]
}
run "fetch_is_scoped_to_the_job_stack" {
  command = apply
  assert {
    condition     = jsondecode(output.policies.fetch.primary).Statement[0].Resource == ["arn:aws:s3:::infra-src/stacks/$${aws:PrincipalTag/seifert:stack}/*"] && jsondecode(output.policies.fetch.primary).Statement[0].Action == ["s3:GetObjectVersion"]
    error_message = "The runner reads named versions of its job's stack's archives only."
  }
  assert {
    condition     = jsondecode(output.policies.resolve.primary).Statement[1].Resource == ["arn:aws:s3:::infra-src/stacks/*"]
    error_message = "The API resolves any stack's archive in the locations."
  }
}
