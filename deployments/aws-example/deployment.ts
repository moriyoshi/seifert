/**
 * An example AWS deployment of Seifert (`seifert validate`, `seifert build`, `seifert infra
 * generate` take this file). Replace the network IDs, the runner image (`seifert build` prints the
 * digest after pushing), the GitHub App and the issuer's grants with your own.
 */
import { auditS3 } from "@moriyoshi/seifert-audit-s3/deployment";
import { s3Blob } from "@moriyoshi/seifert-blob-s3/deployment";
import type { DeploymentConfig } from "@moriyoshi/seifert-core";
import { ecsExecutor } from "@moriyoshi/seifert-executor-ecs/deployment";
import { lambdaExecutor } from "@moriyoshi/seifert-executor-lambda/deployment";
import { eventBridgeNotifier } from "@moriyoshi/seifert-notifier-eventbridge/deployment";
import { sfnOrchestrator } from "@moriyoshi/seifert-orchestrator-sfn/deployment";
import { awsPlatform } from "@moriyoshi/seifert-platform-aws";
import { lambdaReviewer } from "@moriyoshi/seifert-reviewer-lambda/deployment";
import { githubAppSource } from "@moriyoshi/seifert-source-github-app/deployment";
import { s3Source } from "@moriyoshi/seifert-source-s3/deployment";
import { dynamoStore } from "@moriyoshi/seifert-store-dynamodb/deployment";
import { kmsVault } from "@moriyoshi/seifert-vault-kms/deployment";

const deployment: DeploymentConfig = {
  name: "seifert-example",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: "6.75.0",
      region: "ap-northeast-1",
      tags: { app: "seifert" },
    },
  },
  outputs: {},
  // The dashboard (S10) behind an existing HTTPS listener, signing users in with the IdP at the ALB.
  variables: {
    dashboard_oidc_client_secret: { type: "string", sensitive: true },
  },
  platform: awsPlatform({
    roles: ["api", "steps", "runner", "dashboard"],
    split: ["api", "dashboard"],
    http: ["api", "dashboard"],
    dashboard: {
      alb: {
        listenerArn:
          "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:listener/app/seifert/0123456789abcdef/0123456789abcdef",
        host: "seifert.example.com",
        priority: 100,
        auth: {
          oidc: {
            issuer: "https://idp.example.com",
            authorizationEndpoint: "https://idp.example.com/authorize",
            tokenEndpoint: "https://idp.example.com/token",
            userInfoEndpoint: "https://idp.example.com/userinfo",
            clientId: "seifert-dashboard",
            clientSecretVariable: "dashboard_oidc_client_secret",
          },
        },
      },
    },
  }),
  store: dynamoStore(),
  orchestrator: sfnOrchestrator(),
  executors: {
    ecs: ecsExecutor({
      vpcId: "vpc-0123456789abcdef0",
      subnets: ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"],
      image:
        "111111111111.dkr.ecr.ap-northeast-1.amazonaws.com/seifert-runner@sha256:0000000000000000000000000000000000000000000000000000000000000000",
    }),
    // Small stacks on Lambda (S9): at most 14 minutes a job, the same runner image from ECR.
    small: lambdaExecutor({
      vpcId: "vpc-0123456789abcdef0",
      subnets: ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"],
      image:
        "111111111111.dkr.ecr.ap-northeast-1.amazonaws.com/seifert-runner@sha256:0000000000000000000000000000000000000000000000000000000000000000",
    }),
  },
  sources: {
    github: githubAppSource({ appId: 123456, installationId: 7654321 }),
    archives: s3Source({
      locations: [{ bucket: "example-infra-src", prefix: "stacks/" }],
    }),
  },
  blob: s3Blob({ noncurrentVersionRetentionDays: { plans: 1, jobs: 30 } }),
  vault: kmsVault(),
  // Approval and job events on the deployment's own bus (`<name>-events`); route them with rules.
  notifier: eventBridgeNotifier(),
  // Audit events and approval decisions, exported write-once to an Object Lock bucket.
  audit: auditS3(),
  // A managed AI reviewer (S11a): the stack registry's `ai-review` obligation names it, so it is
  // asked for a verdict whenever that obligation's stage opens. It counts only once evaluated:
  // until `seifert reviewer eval --deployment deployment.ts --reviewer planreview --out
  // planreview.evaluation.json` has passed and its record is set as `evaluation` here (import the
  // JSON file), `seifert validate` and `seifert infra generate` refuse the registry at
  // reviewers.planreview.config.evaluation. The function is yours (S11b adds a reference one).
  reviewers: {
    planreview: lambdaReviewer({
      functionArn:
        "arn:aws:lambda:ap-northeast-1:111111111111:function:seifert-example-reviewer:live",
      timeoutSec: 60,
    }),
  },
  backstopMargin: "10m",
  issuers: [
    {
      preset: "github-actions",
      audience: "https://seifert.example.com",
      grants: [
        {
          claim: "repository_id",
          value: "123456789",
          stacks: ["prod-network"],
          scopes: ["plan:create"],
        },
        {
          claim: "repository_id",
          value: "123456789",
          all: [{ claim: "ref", value: "refs/heads/main" }],
          stacks: ["prod-network"],
          scopes: ["apply:create"],
        },
      ],
    },
  ],
  // The ALB asserts who signed in (x-amzn-oidc-data, ES256, signed by the load balancer). Its
  // payload is the IdP's user info and is re-signed on every request, so the recent sign-in
  // bound for approve, reject, unlock and cancel is the ALB's own session (15 minutes here).
  proxyAuth: {
    preset: "aws-alb",
    signer:
      "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:loadbalancer/app/seifert/0123456789abcdef",
    canonicalId: { type: "email" },
    actors: [{ claim: "email_verified", value: true, actor: "human" }],
    recentAuth: { source: "proxy-session", maxAgeSec: 900 },
    grants: [
      {
        claim: "groups",
        value: "platform",
        stacks: ["*all"],
        scopes: ["plan:approve", "credentials:supply", "job:cancel"],
      },
      {
        claim: "email",
        value: "oncall@example.com",
        stacks: ["*all"],
        scopes: ["stack:read", "stack:unlock"],
      },
    ],
    // The IdP's user info carries no groups here; a static directory adds them (S10).
    directory: {
      type: "static",
      members: { "email:alice@example.com": ["platform"] },
    },
  },
};
export default deployment;
