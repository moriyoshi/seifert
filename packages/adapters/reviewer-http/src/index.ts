import { base64ToBytes, type Reviewer } from "@moriyoshi/seifert-core";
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
export { HttpReviewer, signature, signedPayload } from "./reviewer.js";

/** The runtime config: the endpoint and the key itself (the platform reads it from its source). */
export const configSchema = z.strictObject({
  url: z.string().superRefine((text, ctx) => {
    const issue = reviewerUrlIssue(text);
    if (issue) ctx.addIssue({ code: "custom", message: issue });
  }),
  /** Base64 of at least 32 bytes. */
  key: z.string().min(1),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  fetch?: typeof fetch;
  now?: () => number;
}

/** The HTTPS `Reviewer`: one signed POST per review, the answer schema-checked. */
export function create(config: Config, bindings: Bindings = {}): Reviewer {
  const parsed = configSchema.parse(config);
  let key: Uint8Array;
  try {
    key = base64ToBytes(parsed.key.trim());
  } catch {
    throw new Error("reviewer-http: the key is not base64");
  }
  if (key.length < 32)
    throw new Error("reviewer-http: the key must be at least 32 bytes");
  return new HttpReviewer({
    url: parsed.url,
    key,
    ...(bindings.fetch ? { fetch: bindings.fetch } : {}),
    ...(bindings.now ? { now: bindings.now } : {}),
  });
}
