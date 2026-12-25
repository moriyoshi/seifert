import {
  type AdapterManifest,
  type AdapterSelection,
  deploymentValue,
  type InfraDescriptor,
  out,
  reviewerSettingsShape,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

export const REVIEWER_ID = "reviewer-lambda";
/**
 * An asynchronous invocation's payload is limited (256 KB, the documented limit Seifert assumes);
 * the bundle travels as JSON text inside the request, so it stays well below it.
 */
export const MAX_BUNDLE_BYTES = 192 * 1024;
export const DEFAULT_BUNDLE_BYTES = 160 * 1024;
/** The whole event is refused before sending above this (Lambda would refuse it). */
export const MAX_EVENT_BYTES = 256_000;

/** An unqualified or qualified function ARN (a version or an alias). */
export const FUNCTION_ARN =
  /^arn:aws(?:-cn|-us-gov)?:lambda:([a-z0-9-]+):([0-9]{12}):function:[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_$-]{1,128})?$/;
const SECRET_ARN =
  /^arn:aws(?:-cn|-us-gov)?:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]{1,512}$/;

const SUBNET = /^subnet-[0-9a-f]{8,17}$/;
const SECURITY_GROUP = /^sg-[0-9a-f]{8,17}$/;

export const selectionConfigSchema = z
  .strictObject({
    /**
     * The reviewer function (the operator's). A literal, so the evaluation record binds this
     * function; a qualified ARN (an alias or a version) binds it more tightly still. Left out
     * for a reference reviewer the deployment hosts (`reference`, S11b).
     */
    functionArn: z
      .string()
      .regex(FUNCTION_ARN, "must be a Lambda function ARN")
      .optional(),
    ...reviewerSettingsShape,
    /** `auth: hmac`: the Secrets Manager secret holding the key shared with the function. */
    keySecretArn: z
      .string()
      .regex(SECRET_ARN, "must be a Secrets Manager secret ARN")
      .optional(),
    /**
     * A hosted reference reviewer with `backend: anthropic`: the Secrets Manager secret holding
     * the Anthropic API key (the operator creates and fills it; the function reads it once per
     * cold start).
     */
    apiKeySecretArn: z
      .string()
      .regex(SECRET_ARN, "must be a Secrets Manager secret ARN")
      .optional(),
    /**
     * A hosted reference reviewer in a VPC (both or neither): its egress to the model endpoint
     * and to Seifert's API callback is then the subnets' (a NAT gateway or endpoints), kept apart
     * from the control plane. Without them it uses Lambda's own internet egress.
     */
    subnetIds: z
      .array(z.string().regex(SUBNET, "a subnet ID"))
      .min(1)
      .max(16)
      .optional(),
    securityGroupIds: z
      .array(z.string().regex(SECURITY_GROUP, "a security group ID"))
      .min(1)
      .max(5)
      .optional(),
    /** The bundle's size bound (160 KiB by default, at most 192 KiB: an Event invocation's limit). */
    maxBundleBytes: z
      .number()
      .int()
      .min(64 * 1024)
      .max(MAX_BUNDLE_BYTES)
      .optional(),
    /** Emulator or VPC endpoint override: an origin. */
    endpoint: z.url().optional(),
  })
  .superRefine((value, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });
    if (value.auth === "hmac" && value.keySecretArn === undefined)
      issue(
        "keySecretArn",
        "auth: hmac needs keySecretArn, the shared key's secret",
      );
    if (value.auth === "signature" && value.keySecretArn !== undefined)
      issue(
        "keySecretArn",
        "auth: signature signs with the deployment's signer: no HMAC key here",
      );
    if (value.reference === undefined) {
      if (value.functionArn === undefined)
        issue(
          "functionArn",
          "is required: the reviewer function, or reference for a reference reviewer the deployment hosts",
        );
      if (value.verdictKeys === undefined)
        issue("verdictKeys", "is required: the reviewer's public keys");
      for (const key of [
        "apiKeySecretArn",
        "subnetIds",
        "securityGroupIds",
      ] as const)
        if (value[key] !== undefined)
          issue(
            key,
            "is a hosted reference reviewer's setting (set reference)",
          );
      return;
    }
    // A hosted reference reviewer (S11b): its function and its verdict key are the module's.
    if (value.functionArn !== undefined)
      issue(
        "functionArn",
        "a hosted reference reviewer's function is made by the deployment: leave functionArn out",
      );
    if (value.verdictKeys !== undefined)
      issue(
        "verdictKeys",
        "a hosted reference reviewer's verdict key is a KMS key its module makes: leave verdictKeys out",
      );
    if (
      value.reference.backend === "anthropic" &&
      value.apiKeySecretArn === undefined
    )
      issue(
        "apiKeySecretArn",
        "backend anthropic needs apiKeySecretArn, the API key's secret",
      );
    if (
      value.reference.backend !== "anthropic" &&
      value.apiKeySecretArn !== undefined
    )
      issue(
        "apiKeySecretArn",
        `backend ${value.reference.backend} takes no API key`,
      );
    if (
      (value.subnetIds === undefined) !==
      (value.securityGroupIds === undefined)
    )
      issue(
        value.subnetIds === undefined ? "subnetIds" : "securityGroupIds",
        "subnetIds and securityGroupIds go together",
      );
  });
/** Whether a selection config names a reference reviewer the deployment hosts (S11b). */
export const isHosted = (config: { reference?: unknown }): boolean =>
  config.reference !== undefined;
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: REVIEWER_ID,
  kind: "reviewer",
  configSchema: selectionConfigSchema,
  capabilities: { transport: "lambda-invoke-event", delivery: "asynchronous" },
  runtimes: ["node"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/reviewer-lambda`): the `invoke` policy for the roles
 * that call the reviewer (the requirement row `reviewer steps invoke`): `lambda:InvokeFunction` on
 * that function only (and its qualifiers when the ARN names none), and with `auth: hmac`
 * `secretsmanager:GetSecretValue` on the key's secret. The operator's function is not created
 * here. For a hosted reference reviewer (`reference`, S11b) the module computes the function's ARN
 * from its name (`<deployment>-reviewer-<name>`, which the platform's `lambda-app` creates through
 * `reference-reviewer`), makes the verdict key (KMS `ECC_NIST_P256`) and outputs its public JWKS
 * (`verdict_jwks`, the api's verdict keys), the ARN (`function_arn`) and the function's own policy
 * (`function_policy`: `kms:Sign` and `kms:GetPublicKey` on that key, `GetSecretValue` on the API
 * key and the HMAC key, `bedrock-mantle:CreateInference` for Bedrock).
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "reviewer-lambda",
    outputs: {
      policies: { map: { map: "json-document" } },
      function_arn: "string",
      verdict_jwks: "json",
      verdict_key_arn: "string",
      function_policy: "json-document",
    },
  },
  inputs: (config, view, self) => {
    const parsed = selectionConfigSchema.parse(config);
    if (!parsed.reference)
      return {
        function_arn: parsed.functionArn as string,
        ...(parsed.keySecretArn ? { key_secret_arn: parsed.keySecretArn } : {}),
      };
    if (!self?.path.startsWith("reviewer-"))
      throw new Error(
        "reviewer-lambda: a hosted reviewer needs its selection path",
      );
    const own = self;
    return {
      hosted: {
        function_name: hostedFunctionName(
          view.name ?? "",
          own.path.slice("reviewer-".length),
        ),
        backend: parsed.reference.backend,
        api_key_secret_arn: parsed.apiKeySecretArn ?? null,
      },
      ...(parsed.keySecretArn ? { key_secret_arn: parsed.keySecretArn } : {}),
      tags: deploymentValue("tags"),
    };
  },
  resources: { primary: "external" },
  capabilities: { invoke: { primary: out("policies", "invoke", "primary") } },
  bindings: [],
};

/** A hosted reference reviewer's function name (IAM and Lambda allow 64 characters). */
export function hostedFunctionName(deployment: string, name: string): string {
  return `${deployment}-reviewer-${name}`;
}

/** A managed reviewer as a Lambda function, invoked asynchronously with the request (S11a). */
export function lambdaReviewer(
  config: SelectionConfig,
): AdapterSelection<SelectionConfig> {
  return {
    manifest,
    infra,
    config: selectionConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/seifert-reviewer-lambda",
  };
}
