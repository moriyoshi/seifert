/**
 * The audit export (ARCHITECTURE.md, "Security posture" and "Jobs, queueing and concurrency"):
 * the store's audit events and the approval decision records they point at, copied to an archive
 * whose objects cannot be changed or deleted (S3 with Object Lock, `audit-s3`).
 *
 * - **The `AuditArchive` port** writes an object once: `putOnce` of a key that exists already
 *   leaves it as it is and answers `exists`, so exporting a record twice is harmless.
 * - **Keys** are deterministic: `audit/<stack>/<ts>-<id>.json` per audit event (its store key)
 *   and `decisions/<stack>/<planId>/<decisionId>.json` per decision record (with the decider's
 *   claims, the plan hash and fingerprints it was bound to, and any carry-over link).
 * - **The exporter** walks a stack's audit events after the stack's cursor (`StackState.auditCursor`,
 *   advanced with a compare-and-set once a batch is archived), exporting the decision record of
 *   each `decision.*` event before the event. A crash between the archive and the cursor only
 *   repeats writes, which `putOnce` absorbs. The workflow runs it for the job's stack at the end of
 *   Finalize and of the gate (best effort: a failure is logged and the next run catches up).
 */
import type { Clock } from "./ports.js";
import { STACK_NAME_RULE } from "./stack-registry.js";
import { type AuditEvent, auditKey, RECORD_ID, type Store } from "./store.js";

export interface AuditArchive {
  /** Write `body` under `key` unless an object is there already. */
  putOnce(key: string, body: Uint8Array): Promise<"written" | "exists">;
}

/** Every key the exporter writes; adapters refuse anything else. */
export const AUDIT_ARCHIVE_KEY =
  /^(?:audit\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\/[0-9]{15}-[A-Za-z0-9][A-Za-z0-9._-]{0,127}|decisions\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})\.json$/;

export class AuditArchiveError extends Error {
  override name = "AuditArchiveError";
  constructor(
    readonly code: "invalid" | "denied" | "unavailable",
    message: string,
  ) {
    super(message);
  }
}

export function auditEventKey(
  event: Pick<AuditEvent, "stack" | "at" | "id">,
): string {
  if (!STACK_NAME_RULE.test(event.stack) || !RECORD_ID.test(event.id))
    throw new AuditArchiveError("invalid", "not an audit event of a stack");
  return `audit/${event.stack}/${auditKey(event.at, event.id).replace("#", "-")}.json`;
}
export function decisionKey(
  stack: string,
  planId: string,
  decisionId: string,
): string {
  if (
    !STACK_NAME_RULE.test(stack) ||
    !RECORD_ID.test(planId) ||
    !RECORD_ID.test(decisionId)
  )
    throw new AuditArchiveError("invalid", "not a decision of a plan");
  return `decisions/${stack}/${planId}/${decisionId}.json`;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value);
}
const bytes = (value: unknown) =>
  new TextEncoder().encode(`${canonical(value)}\n`);

export interface AuditExporterOptions {
  store: Store;
  archive: AuditArchive;
  clock: Clock;
  /** Audit events read per page. Default 100. */
  pageSize?: number;
  /** Pages per run, so one run stays short. Default 20. */
  maxPages?: number;
}

export class AuditExporter {
  constructor(private readonly options: AuditExporterOptions) {}

  /** Export the stack's audit events after its cursor; returns how many objects were written. */
  async exportStack(
    stack: string,
  ): Promise<{ written: number; cursor?: string }> {
    const { store, archive } = this.options;
    let written = 0;
    let cursor = (await store.getStackState(stack))?.auditCursor;
    for (let page = 0; page < (this.options.maxPages ?? 20); page++) {
      const { events, next } = await store.listAudit(stack, {
        ...(cursor ? { after: cursor } : {}),
        limit: this.options.pageSize ?? 100,
      });
      if (!events.length) break;
      for (const event of events) {
        const decisionId =
          event.type.startsWith("decision.") &&
          event.planId &&
          event.data &&
          typeof event.data === "object" &&
          !Array.isArray(event.data) &&
          typeof event.data.decisionId === "string"
            ? event.data.decisionId
            : undefined;
        if (decisionId && event.planId) {
          const decision = await store.getDecision(decisionId);
          if (decision?.planId === event.planId)
            if (
              (await archive.putOnce(
                decisionKey(stack, decision.planId, decision.id),
                bytes(decision),
              )) === "written"
            )
              written++;
        }
        if (
          (await archive.putOnce(auditEventKey(event), bytes(event))) ===
          "written"
        )
          written++;
      }
      const last = events.at(-1) as AuditEvent;
      cursor = auditKey(last.at, last.id);
      await this.advance(stack, cursor);
      if (!next) break;
    }
    return { written, ...(cursor ? { cursor } : {}) };
  }

  /** Move the stack's cursor forward (never back), with a compare-and-set on its state. */
  private async advance(stack: string, cursor: string): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const state = await this.options.store.getStackState(stack);
      if (state?.auditCursor !== undefined && state.auditCursor >= cursor)
        return;
      const version = state?.version ?? 0;
      const result = await this.options.store.transact([
        {
          op: "putState",
          expectedVersion: version,
          state: {
            ...(state ?? { stack, generation: 0 }),
            stack,
            version: version + 1,
            auditCursor: cursor,
          },
        },
      ]);
      if (result.ok) return;
    }
  }
}
