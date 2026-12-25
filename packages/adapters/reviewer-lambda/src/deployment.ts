import {
  type AdapterManifest,
  type AdapterSelection,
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

export const selectionConfigSchema = z
  .strictObject({
    /**
     * The reviewer function (the operator's, or a later slice's reference reviewer). A literal, so
     * the evaluation record binds this function; a qualified ARN (an alias or a version) binds it
     * more tightly still.
     */
    functionArn: z
      .string()
      .regex(FUNCTION_ARN, "must be a Lambda function ARN"),
    ...reviewerSettingsShape,
    /** `auth: hmac`: the Secrets Manager secret holding the key shared with the function. */
    keySecretArn: z
      .string()
      .regex(SECRET_ARN, "must be a Secrets Manager secret ARN")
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
    if (value.auth === "hmac" && value.keySecretArn === undefined)
      ctx.addIssue({
        code: "custom",
        path: ["keySecretArn"],
        message: "auth: hmac needs keySecretArn, the shared key's secret",
      });
    if (value.auth === "signature" && value.keySecretArn !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["keySecretArn"],
        message:
          "auth: signature signs with the deployment's signer: no HMAC key here",
      });
  });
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
 * `secretsmanager:GetSecretValue` on the key's secret. The function is not created here.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "reviewer-lambda",
    outputs: { policies: { map: { map: "json-document" } } },
  },
  inputs: (config) => {
    const parsed = selectionConfigSchema.parse(config);
    return {
      function_arn: parsed.functionArn,
      ...(parsed.keySecretArn ? { key_secret_arn: parsed.keySecretArn } : {}),
    };
  },
  resources: { primary: "external" },
  capabilities: { invoke: { primary: out("policies", "invoke", "primary") } },
  bindings: [],
};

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
