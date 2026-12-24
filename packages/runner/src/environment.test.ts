import { describe, expect, it } from "vitest";
import { assertScrubbed, terraformEnvironment } from "./environment.js";

/** What a runner may find in its own environment on Lambda, ECS and CodeBuild (and a developer's shell). */
const RUNNER_ENV = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/root",
  AWS_ACCESS_KEY_ID: "ASIAQWERTYUIOPASDFGH",
  AWS_SECRET_ACCESS_KEY: "secret",
  AWS_SESSION_TOKEN: "session",
  AWS_PROFILE: "admin",
  AWS_ROLE_ARN: "arn:aws:iam::111111111111:role/x",
  AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/token",
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc",
  AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials",
  AWS_CONTAINER_AUTHORIZATION_TOKEN: "runner-token",
  ECS_CONTAINER_METADATA_URI: "http://169.254.170.2/v3/x",
  ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/x",
  AWS_EXECUTION_ENV: "AWS_ECS_FARGATE",
  AWS_LAMBDA_FUNCTION_NAME: "runner",
  AWS_LAMBDA_RUNTIME_API: "127.0.0.1:9001",
  LAMBDA_TASK_ROOT: "/var/task",
  LAMBDA_RUNTIME_DIR: "/var/runtime",
  _HANDLER: "index.handler",
  _X_AMZN_TRACE_ID: "Root=1-abc",
  CODEBUILD_BUILD_ID: "build:1",
  CODEBUILD_AUTH_TOKEN: "cb-token",
  CODEBUILD_SRC_DIR: "/codebuild/output/src",
  TF_LOG: "TRACE",
  TF_LOG_PATH: "/tmp/tf.log",
  TF_CLI_ARGS: "-target=x",
  TF_CLI_ARGS_plan: "-refresh=false",
  TF_PLUGIN_CACHE_DIR: "/cache",
  TF_VAR_secret: "x",
  TF_TOKEN_app_terraform_io: "tfc-token",
  SEIFERT_JOB_ID: "job-1",
  GITHUB_TOKEN: "ghs_x",
  NODE_OPTIONS: "--require /tmp/x.js",
  HTTPS_PROXY: "http://proxy.internal:3128",
  SSL_CERT_FILE: "/etc/ssl/cert.pem",
};

const options = {
  inherited: RUNNER_ENV,
  terraform: "/opt/seifert/bin/terraform",
  home: "/tmp/job/home",
  tmpDir: "/tmp/job/tmp",
  dataDir: "/tmp/job/tfdata",
  cliConfigFile: "/tmp/job/terraform.rc",
  credentials: {
    fullUri: "http://127.0.0.1:40000/credentials",
    token: "endpoint-token",
  },
  region: "ap-northeast-1",
};

describe("Terraform's environment", () => {
  it("is built from an allow-list and holds none of the runner's credentials or settings", () => {
    expect(terraformEnvironment(options)).toEqual({
      PATH: "/opt/seifert/bin",
      HOME: "/tmp/job/home",
      TMPDIR: "/tmp/job/tmp",
      TF_IN_AUTOMATION: "1",
      TF_INPUT: "0",
      TF_CLI_CONFIG_FILE: "/tmp/job/terraform.rc",
      TF_DATA_DIR: "/tmp/job/tfdata",
      CHECKPOINT_DISABLE: "1",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:40000/credentials",
      AWS_CONTAINER_AUTHORIZATION_TOKEN: "endpoint-token",
      AWS_EC2_METADATA_DISABLED: "true",
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
      AWS_STS_REGIONAL_ENDPOINTS: "regional",
      AWS_REGION: "ap-northeast-1",
      AWS_DEFAULT_REGION: "ap-northeast-1",
      HTTPS_PROXY: "http://proxy.internal:3128",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
    });
  });
  it("selects the default slot's profile and no other credential source for credential slots", () => {
    const env = terraformEnvironment({
      ...options,
      credentials: {
        configFile: "/tmp/job/aws-config",
        profile: "seifert-slot-a",
      },
    });
    expect(env).toMatchObject({
      AWS_CONFIG_FILE: "/tmp/job/aws-config",
      AWS_PROFILE: "seifert-slot-a",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    });
    for (const name of [
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN",
      "AWS_EC2_METADATA_DISABLED",
    ])
      expect(env[name]).toBeUndefined();
    expect(() =>
      assertScrubbed({
        ...env,
        AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:1/",
      }),
    ).toThrow(/slot profiles/);
    expect(() =>
      assertScrubbed({ ...env, AWS_EC2_METADATA_DISABLED: "true" }),
    ).toThrow(/slot profiles/);
  });
  it("never passes an inherited value for a key the runner sets", () => {
    const env = terraformEnvironment(options);
    for (const [name, value] of Object.entries(RUNNER_ENV))
      if (name in env && !["HTTPS_PROXY", "SSL_CERT_FILE"].includes(name))
        expect(env[name]).not.toBe(value);
  });
  it("refuses to pass through names that carry credentials or settings", () => {
    for (const name of [
      "AWS_PROFILE",
      "ECS_CONTAINER_METADATA_URI_V4",
      "CODEBUILD_AUTH_TOKEN",
      "TF_LOG",
      "PATH",
      "_HANDLER",
    ])
      expect(() =>
        terraformEnvironment({ ...options, passThrough: [name] }),
      ).toThrow(`runner.passThrough: ${name}`);
  });
  it("assertScrubbed catches a leaked variable", () => {
    expect(() =>
      assertScrubbed({ PATH: "/x", AWS_SESSION_TOKEN: "x" }),
    ).toThrow(/AWS_SESSION_TOKEN/);
    expect(() =>
      assertScrubbed({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/x" }),
    ).toThrow();
    expect(() => assertScrubbed({ LAMBDA_TASK_ROOT: "/x" })).toThrow();
    expect(() => assertScrubbed({ TF_LOG: "off" })).toThrow();
  });
});
