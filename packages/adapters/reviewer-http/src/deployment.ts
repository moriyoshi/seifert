import {
  type AdapterManifest,
  type AdapterSelection,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  out,
  reviewerSettingsShape,
} from "@moriyoshi/seifert-core";
import { z } from "zod";

export const REVIEWER_ID = "reviewer-http";
/** The bundle's bound: a reviewer endpoint may take less, never more than 1 MiB here. */
export const MAX_BUNDLE_BYTES = 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** `https://...`, or plain `http://` to a loopback address (development only). */
export function reviewerUrlIssue(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "must be an absolute URL";
  }
  if (url.username || url.password) return "must not carry credentials";
  if (url.hash) return "must not have a fragment";
  if (url.protocol === "https:") return undefined;
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return undefined;
  return "must be https (plain http only to a loopback address)";
}

const SECRET_ARN =
  /^arn:aws(?:-cn|-us-gov)?:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]{1,512}$/;

export const selectionConfigSchema = z
  .strictObject({
    /** The endpoint Seifert POSTs each request to (it answers 202 and delivers the verdict later). */
    url: z.string().superRefine((text, ctx) => {
      const issue = reviewerUrlIssue(text);
      if (issue) ctx.addIssue({ code: "custom", message: issue });
    }),
    ...reviewerSettingsShape,
    /**
     * `auth: hmac` on the aws platform: the Secrets Manager secret holding the HMAC key (base64
     * of at least 32 random bytes, shared with the endpoint). The operator creates and fills it.
     */
    keySecretArn: z
      .string()
      .regex(SECRET_ARN, "must be a Secrets Manager secret ARN")
      .optional(),
    /** `auth: hmac` on the standalone platform: the key as a runtime value, `env("NAME")`. */
    key: z
      .custom<EnvRef>(
        (value) => isEnvRef(value) && value.phase === "runtime",
        "must be a runtime environment reference (env(...))",
      )
      .optional(),
    /** The bundle's size bound (256 KiB by default). */
    maxBundleBytes: z
      .number()
      .int()
      .min(64 * 1024)
      .max(MAX_BUNDLE_BYTES)
      .optional(),
  })
  .superRefine((value, ctx) => {
    const sources =
      Number(value.keySecretArn !== undefined) +
      Number(value.key !== undefined);
    if (value.auth === "hmac" && sources !== 1)
      ctx.addIssue({
        code: "custom",
        path: ["keySecretArn"],
        message:
          "auth: hmac needs exactly one key source: keySecretArn (aws) or key (standalone)",
      });
    if (value.auth === "signature" && sources !== 0)
      ctx.addIssue({
        code: "custom",
        path: [value.key !== undefined ? "key" : "keySecretArn"],
        message:
          "auth: signature signs with the deployment's signer: no HMAC key here",
      });
    if (value.verdictKeys === undefined)
      ctx.addIssue({
        code: "custom",
        path: ["verdictKeys"],
        message: "is required: the reviewer's public keys",
      });
  });
export type SelectionConfig = z.input<typeof selectionConfigSchema>;

export const manifest: AdapterManifest<SelectionConfig> = {
  id: REVIEWER_ID,
  kind: "reviewer",
  configSchema: selectionConfigSchema,
  capabilities: { transport: "https", delivery: "asynchronous" },
  runtimes: ["node"],
  requires: [],
};

/**
 * HCL module contract (`infra/modules/aws/reviewer-http`), for `auth: hmac` with `keySecretArn`:
 * the `invoke` policy for the roles that call the reviewer (the requirement row `reviewer steps
 * invoke`): `secretsmanager:GetSecretValue` on the HMAC key's secret only. The secret and the
 * endpoint are the operator's. Any other form needs no cloud access and has no module.
 */
export const infra: InfraDescriptor<SelectionConfig> = {
  module: {
    provider: "aws",
    component: "reviewer-http",
    outputs: { policies: { map: { map: "json-document" } } },
  },
  inputs: (config) => {
    const parsed = selectionConfigSchema.parse(config);
    return { key_secret_arn: parsed.keySecretArn ?? "" };
  },
  resources: { primary: "external" },
  capabilities: { invoke: { primary: out("policies", "invoke", "primary") } },
  bindings: [],
};

/** Signed requests (or a runtime key): calling an HTTPS endpoint needs no cloud access. */
const accessFreeInfra: InfraDescriptor<SelectionConfig> = {
  module: { provider: "local", component: "reviewer-http", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "external" },
  capabilities: { invoke: { primary: null } },
  bindings: [],
};

/**
 * A managed reviewer behind an HTTPS endpoint (S11a). Seifert POSTs `{ request, hmac?, bundle }`
 * (`review-protocol.ts`), expects `202 Accepted`, and reads the reviewer's signed verdict at the
 * request's callback URL later.
 */
export function httpReviewer(
  config: SelectionConfig,
): AdapterSelection<SelectionConfig> {
  const parsed = selectionConfigSchema.parse(config);
  return parsed.auth === "hmac" && parsed.keySecretArn !== undefined
    ? {
        manifest,
        infra,
        config: parsed,
        runtimeModule: "@moriyoshi/seifert-reviewer-http",
      }
    : {
        manifest: { ...manifest, accessFreeCapabilities: ["invoke"] },
        infra: accessFreeInfra,
        config: parsed,
        runtimeModule: "@moriyoshi/seifert-reviewer-http",
      };
}
