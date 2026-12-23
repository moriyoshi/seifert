import type { Clock, Store } from "@moriyoshi/seifert-core";
import { z } from "zod";
import { SqliteStore } from "./store.js";

export const configSchema = z.strictObject({
  /** The database file; `:memory:` for tests. */
  path: z.string().min(1),
  busyTimeoutMs: z.number().int().min(0).max(600_000).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  clock?: Clock;
}

export { infra, manifest, sqliteStore } from "./deployment.js";

/** The standalone platform's `Store`. */
export function create(config: Config, bindings: Bindings = {}): Store {
  const parsed = configSchema.parse(config);
  return new SqliteStore({
    path: parsed.path,
    ...(parsed.busyTimeoutMs === undefined
      ? {}
      : { busyTimeoutMs: parsed.busyTimeoutMs }),
    ...(bindings.clock ? { clock: bindings.clock } : {}),
  });
}
