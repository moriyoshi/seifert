import type { RequestAuth, Reviewer } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { reviewerUrlIssue } from "./deployment.js";
import { HttpReviewer } from "./reviewer.js";

export {
  httpReviewer,
  infra,
  MAX_BUNDLE_BYTES,
  manifest,
  REVIEWER_ID,
  reviewerUrlIssue,
  selectionConfigSchema,
} from "./deployment.js";
export { HttpReviewer } from "./reviewer.js";

/** The runtime config: the endpoint. How requests are authenticated is a binding (`auth`). */
export const configSchema = z.strictObject({
  url: z.string().superRefine((text, ctx) => {
    const issue = reviewerUrlIssue(text);
    if (issue) ctx.addIssue({ code: "custom", message: issue });
  }),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** The deployment's signer (`auth: signature`) or the shared key (`auth: hmac`, 32 bytes or more). */
  auth: RequestAuth;
  fetch?: typeof fetch;
}

/** The HTTPS `Reviewer`: one signed POST per request, answered 202; the verdict comes later. */
export function create(config: Config, bindings: Bindings): Reviewer {
  const parsed = configSchema.parse(config);
  if (bindings.auth.kind === "hmac" && bindings.auth.key.length < 32)
    throw new Error("reviewer-http: the HMAC key must be at least 32 bytes");
  return new HttpReviewer({
    url: parsed.url,
    auth: bindings.auth,
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
  });
}
