import type { BlobStore } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { FsBlobStore } from "./blob.js";

export const configSchema = z.strictObject({
  /** An absolute directory. */
  root: z.string().min(1),
  maxObjectBytes: z
    .number()
    .int()
    .min(1)
    .max(2 ** 31)
    .optional(),
});
export type Config = z.input<typeof configSchema>;
export type Bindings = Record<string, never>;

export { FsBlobStore } from "./blob.js";
export { fsBlob, infra, manifest } from "./deployment.js";

/** The standalone `BlobStore` over a local directory. */
export function create(config: Config, _bindings: Bindings = {}): BlobStore {
  const parsed = configSchema.parse(config);
  return new FsBlobStore({
    root: parsed.root,
    maxObjectBytes: parsed.maxObjectBytes ?? 256 * 1024 * 1024,
  });
}
