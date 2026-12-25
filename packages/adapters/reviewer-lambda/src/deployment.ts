import {
  type AdapterManifest,
  type AdapterSelection,
  type InfraDescriptor,
  out,
  reviewerSettingsShape,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

export const REVIEWER_ID = "reviewer-lambda";
/** Lambda's synchronous payload limit is 6 MB; a bundle stays far below it. */
export const MAX_BUNDLE_BYTES = 1024 * 1024;

/** An unqualified or qualified function ARN (a version or an alias). */
export const FUNCTION_ARN =
  /^arn:aws(?:-cn|-us-gov)?:lambda:([a-z0-9-]+):([0-9]{12}):function:[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_$-]{1,128})?$/;

export const selectionConfigSchema = z.strictObject({
  /**
   * The reviewer function (the operator's, or a later slice's reference reviewer). A literal, so
   * the evaluation record binds this function; a qualified ARN (an alias or a version) binds it
   * more tightly still.
   */
  functionArn: z.string().regex(FUNCTION_ARN, "must be a Lambda function ARN"),
  ...reviewerSettingsShape,
  /** The bundle's size bound (256 KiB by default). */
  maxBundleBytes: z
    .number()
    .int()
    .min(64 * 1024)
    .max(MAX_BUNDLE_BYTES)
    .optional(),
  /** Emulator or VPC endpoint override: an origin. */
  endpoint: z.url().optional(),
});
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: REVIEWER_ID,
  kind: "reviewer",
  configSchema: selectionConfigSchema,
  capabilities: { transport: "lambda-invoke" },
  runtimes: ["node"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/reviewer-lambda`): the `invoke` policy for the roles
 * that call the reviewer (the requirement row `reviewer steps invoke`): `lambda:InvokeFunction`
 * on that function only (and its qualifiers when the ARN names none). The function is not
 * created here.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "reviewer-lambda",
    outputs: { policies: { map: { map: "json-document" } } },
  },
  inputs: (config) => ({
    function_arn: selectionConfigSchema.parse(config).functionArn,
  }),
  resources: { primary: "external" },
  capabilities: { invoke: { primary: out("policies", "invoke", "primary") } },
  bindings: [],
};

/** A managed reviewer as a Lambda function, invoked synchronously with the bundle (S11a). */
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
