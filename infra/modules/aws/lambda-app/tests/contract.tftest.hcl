# Forked from errtraq (https://github.com/moriyoshi/errtraq) infra/modules/aws/lambda-app/tests/contract.tftest.hcl
# at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md. Rewritten for Seifert (S6c).
mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/example-fn" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-northeast-1:111111111111:log-group:/aws/lambda/example-fn" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:111111111111:function:example-fn", invoke_arn = "arn:aws:apigateway:ap-northeast-1:lambda:path/2015-03-31/functions/arn:aws:lambda:ap-northeast-1:111111111111:function:example-fn/invocations" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:targetgroup/example-dashboard/0123456789abcdef" }
  }
  mock_resource "aws_apigatewayv2_api" {
    defaults = { id = "abc123", api_endpoint = "https://abc123.execute-api.ap-northeast-1.amazonaws.com", execution_arn = "arn:aws:execute-api:ap-northeast-1:111111111111:abc123" }
  }
}
variables {
  name = "example"
  tags = { app = "seifert" }
  functions = {
    api = {
      roles       = ["api"], http = ["api"], artifact = "tests/artifact.txt", memory_mb = 512, timeout_sec = 30, architecture = "arm64"
      environment = { SEIFERT_STORE_TABLE = "example" }, policies = ["{\"Version\":\"2012-10-17\",\"Statement\":[]}"], secret_reads = []
    }
    steps = {
      roles       = ["steps"], http = [], artifact = "tests/artifact.txt", memory_mb = 512, timeout_sec = 60, architecture = "arm64"
      environment = {}, policies = [], secret_reads = ["arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:example-github-app-AbCdEf"]
    }
  }
  json_environment = { api = { SEIFERT_ISSUERS = [{ preset = "github-actions", audience = "https://seifert.example.test" }] } }
  registry         = { file = "tests/registry.json", bucket = "example-blob" }
}
run "functions_registry_and_api" {
  command = apply
  assert {
    condition     = aws_lambda_function.function["api"].function_name == "example-api" && aws_lambda_function.function["steps"].function_name == "example-steps" && aws_lambda_function.function["api"].runtime == "nodejs22.x"
    error_message = "One function per physical function, named <name>-<id> (the state machine invokes steps by that name)."
  }
  assert {
    condition     = aws_lambda_function.function["api"].environment[0].variables.SEIFERT_ROLES == "api" && jsondecode(aws_lambda_function.function["api"].environment[0].variables.SEIFERT_ISSUERS)[0].preset == "github-actions" && aws_lambda_function.function["api"].environment[0].variables.SEIFERT_STORE_TABLE == "example"
    error_message = "The environment carries the roles, the bindings and the JSON-encoded settings."
  }
  assert {
    condition     = aws_s3_object.registry[0].key == "registry/${filesha256("tests/registry.json")}.json" && aws_lambda_function.function["steps"].environment[0].variables.SEIFERT_REGISTRY == "s3://example-blob/registry/${filesha256("tests/registry.json")}.json" && aws_lambda_function.function["steps"].environment[0].variables.SEIFERT_REGISTRY_SHA256 == filesha256("tests/registry.json")
    error_message = "The registry is a content-addressed object, and the functions get its location and digest."
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.registry["api"].policy).Statement[0].Resource == "arn:aws:s3:::example-blob/registry/${filesha256("tests/registry.json")}.json" && jsondecode(aws_iam_role_policy.registry["api"].policy).Statement[0].Action == ["s3:GetObject"]
    error_message = "A function reads exactly its registry version."
  }
  assert {
    condition     = length(aws_iam_role_policy.capability) == 1 && length(aws_iam_role_policy.secret_reads) == 1 && length(module.api_gateway) == 1 && output.api_url == "https://abc123.execute-api.ap-northeast-1.amazonaws.com"
    error_message = "Derived policies and secret reads per function; the api function behind the HTTP API."
  }
  assert {
    condition     = aws_lambda_function.function["steps"].environment[0].variables.SEIFERT_API_URL == "https://abc123.execute-api.ap-northeast-1.amazonaws.com" && !contains(keys(aws_lambda_function.function["api"].environment[0].variables), "SEIFERT_API_URL")
    error_message = "The steps function gets the HTTP API's endpoint for review callbacks (S11a); the api function does not."
  }
}
run "reject_runner_role" {
  command = plan
  variables {
    functions = {
      runner = {
        roles       = ["runner"], http = [], artifact = "tests/artifact.txt", memory_mb = 512, timeout_sec = 30, architecture = "arm64"
        environment = {}, policies = [], secret_reads = []
      }
    }
  }
  expect_failures = [var.functions]
}
run "reject_dashboard_sharing_a_function" {
  command = plan
  variables {
    functions = {
      shared = {
        roles       = ["api", "dashboard"], http = ["api"], artifact = "tests/artifact.txt", memory_mb = 512, timeout_sec = 30, architecture = "arm64"
        environment = {}, policies = [], secret_reads = []
      }
    }
  }
  expect_failures = [var.functions]
}
run "reject_module_owned_environment" {
  command = plan
  variables {
    functions = {
      api = {
        roles       = ["api"], http = ["api"], artifact = "tests/artifact.txt", memory_mb = 512, timeout_sec = 30, architecture = "arm64"
        environment = { SEIFERT_REGISTRY = "s3://elsewhere/x" }, policies = [], secret_reads = []
      }
    }
  }
  expect_failures = [var.functions]
}
run "runner_job_role" {
  command = apply
  variables {
    runner_base_role_arns = ["arn:aws:iam::111111111111:role/example-runner-task-0001", "arn:aws:iam::111111111111:role/example-runner-fn-0001"]
    runner_job_policies   = ["{\"Version\":\"2012-10-17\",\"Statement\":[]}"]
  }
  assert {
    condition     = module.runner_job_role[0].job_role_name == "example-runner-job" && output.runner_job_role_arn == module.runner_job_role[0].job_role_arn
    error_message = "One job role for the deployment's executors, by its fixed name."
  }
}
run "dashboard_behind_the_alb" {
  command = apply
  override_data {
    target = module.dashboard_alb[0].data.aws_lb_listener.this
    values = { protocol = "HTTPS", load_balancer_arn = "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:loadbalancer/app/seifert/0123456789abcdef" }
  }
  variables {
    functions = {
      api = {
        roles       = ["api"], http = ["api"], artifact = "tests/artifact.txt", memory_mb = 512, timeout_sec = 30, architecture = "arm64"
        environment = {}, policies = [], secret_reads = []
      }
      dashboard = {
        roles       = ["dashboard"], http = ["dashboard"], artifact = "tests/artifact.txt", memory_mb = 512, timeout_sec = 29, architecture = "arm64"
        environment = {}, policies = [], secret_reads = []
      }
    }
    dashboard_alb = {
      listener_arn    = "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:listener/app/seifert/0123456789abcdef/0123456789abcdef"
      host            = "seifert.example.com"
      priority        = 100
      session_timeout = 900
      auth            = { oidc = { issuer = "https://idp.example.com", authorization_endpoint = "https://idp.example.com/a", token_endpoint = "https://idp.example.com/t", user_info_endpoint = "https://idp.example.com/u", client_id = "seifert" } }
    }
    dashboard_oidc_client_secret = "s3cret"
  }
  assert {
    condition     = length(module.dashboard_alb) == 1 && output.dashboard_url == "https://seifert.example.com" && output.dashboard_load_balancer_arn == "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:loadbalancer/app/seifert/0123456789abcdef"
    error_message = "The dashboard function is exposed behind the given listener; the load balancer is the assertion's signer."
  }
}
run "no_dashboard_without_dashboard_alb" {
  command = apply
  assert {
    condition     = length(module.dashboard_alb) == 0 && output.dashboard_url == ""
    error_message = "Without dashboard_alb the dashboard is not exposed."
  }
}
run "hosts_a_reference_reviewer_apart_from_the_control_plane" {
  command = apply
  variables {
    reviewers = {
      planreview = {
        function_name = "example-reviewer-planreview", artifact = "tests/artifact.txt", memory_mb = 512, timeout_sec = 900, architecture = "arm64"
        environment   = { SEIFERT_REVIEWER_NAME = "planreview" }
        policy        = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
      }
    }
    reviewer_json_environment = { planreview = { SEIFERT_REVIEWER_REFERENCE = { backend = "anthropic", model = "claude-opus-5-5" } } }
  }
  assert {
    condition     = module.reviewer["planreview"].function_name == "example-reviewer-planreview" && !contains(keys(aws_lambda_function.function), "reviewer")
    error_message = "A hosted reviewer is its own function, not a control-plane one."
  }
  assert {
    condition     = jsondecode(module.reviewer["planreview"].environment_variables.SEIFERT_REVIEWER_REFERENCE).backend == "anthropic"
    error_message = "The reference block is JSON-encoded into the reviewer's environment."
  }
}
