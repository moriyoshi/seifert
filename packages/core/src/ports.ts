// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/ports.ts (Logger, SecretSource only)
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// TODO(S1): the Store, Orchestrator, Executor, Source, Blob, Vault, Notifier and Reviewer ports.

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}
export interface SecretSource {
  read(identifier: string): Promise<string>;
}
