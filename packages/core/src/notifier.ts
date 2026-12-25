/**
 * The `Notifier` port (ARCHITECTURE.md, "Ports" and "Approvals"): approval and job events delivered
 * at least once. The workflow announces them (`workflow.ts`, the Notify step, retried by the
 * engine), so a delivery may repeat; every event has a deterministic `id` and adapters are
 * idempotent on it (a receiver that cannot dedupe gets the `id` to do so). Adapters:
 * `notifier-eventbridge`, `notifier-github-pr` (S7).
 *
 * Notifications are outbound only (decided 2026-12-24, S7 default): approvals are given through
 * Seifert's API and CLI; nothing a notification's receiver does is read back as a decision.
 */
import type { JobKind, JobPhase, JobStatus } from "./job-state.js";
import type { PinnedSource } from "./sources.js";

export const NOTIFICATION_TYPES = [
  "stage.opened",
  "decision.recorded",
  "gate.approved",
  "gate.rejected",
  "gate.expired",
  "job.finished",
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface NotificationEvent {
  /** Deterministic: the same occurrence always has the same id (`<jobId>:<what>`). */
  id: string;
  type: NotificationType;
  at: number;
  stack: string;
  jobId: string;
  kind: JobKind;
  phase: JobPhase;
  /** The job's status when the event was announced. */
  status: JobStatus;
  planId?: string;
  /** `stage.opened`: the stage and the obligations it asks for. */
  stage?: string;
  obligations?: string[];
  /** `decision.recorded`. */
  decision?: {
    id: string;
    decision: "approve" | "reject" | "withdraw" | "abstain";
    canonicalId: string;
    actor: string;
    carried?: boolean;
  };
  /** The job's pinned source (the GitHub notifier needs the repository and commit). */
  source?: Pick<PinnedSource, "kind" | "type"> & {
    repoId?: number;
    repo?: string;
    sha?: string;
    ref?: string;
  };
  /** A short human-readable line (no secrets: built from ids and statuses only). */
  summary: string;
}

export interface Notifier {
  /** Deliver one event; throws on failure (the workflow retries). Idempotent on `event.id`. */
  deliver(event: NotificationEvent): Promise<void>;
}

/** A delivery failed for a reason worth retrying (`retryable`) or not. */
export class NotifierError extends Error {
  override name = "NotifierError";
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** The event's source fields of a pinned source. */
export function notificationSource(
  source: PinnedSource | undefined,
): NotificationEvent["source"] {
  if (!source) return undefined;
  return source.kind === "github"
    ? {
        kind: source.kind,
        type: source.type,
        repoId: source.repoId,
        repo: source.repo,
        sha: source.sha,
        ref: source.ref,
      }
    : { kind: source.kind, type: source.type };
}
