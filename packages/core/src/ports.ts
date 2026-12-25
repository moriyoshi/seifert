// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/ports.ts (Logger, SecretSource only)
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// The `Store` port is in `store.ts` (S4), the `Source` port in `sources.ts` (S5), `Vault` in `vault.ts`, `Blob`
// (`BlobStore`) in `blob.ts`, `Executor` in `executor.ts` and `Orchestrator` in `orchestrator.ts` (S6).
// `Notifier` is in `notifier.ts` (S7), `Reviewer` in `reviewer.ts` (S11a).

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}
export interface SecretSource {
  read(identifier: string): Promise<string>;
}

/** Wall-clock time in epoch milliseconds. Injected so the scheduler is testable. */
export interface Clock {
  now(): number;
}
/** Fresh identifiers (job, plan, decision and audit event IDs). */
export interface IdGenerator {
  next(): string;
}
export const systemClock: Clock = { now: () => Date.now() };
export const randomIds: IdGenerator = { next: () => crypto.randomUUID() };
