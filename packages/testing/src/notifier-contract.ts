import {
  type NotificationEvent,
  type Notifier,
  NotifierError,
} from "@moriyoshi/seifert-core";
import { describe, expect, it } from "vitest";

/**
 * The `Notifier` contract (ARCHITECTURE.md, "Ports"): deliver an event, at least once, idempotent
 * on its `id`. A fixture exposes what the backend received (by event id) and can make the next
 * delivery fail. A backend that cannot deduplicate (EventBridge) receives the `id` in every copy,
 * so its consumers can.
 */
export interface NotifierFixture {
  notifier: Notifier;
  /** What the backend received, in order: each copy's event id and type. */
  received(): Promise<{ id: string; type: string }[]>;
  /** The backend refuses the next delivery. */
  failNext(): void;
  dispose?(): Promise<void>;
}

export function sampleEvent(
  overrides: Partial<NotificationEvent> = {},
): NotificationEvent {
  return {
    id: "job-1:stage:owners",
    type: "stage.opened",
    at: 1_766_000_000_000,
    stack: "net",
    jobId: "job-1",
    kind: "plan",
    phase: "plan",
    status: "AWAITING_APPROVAL",
    planId: "plan-1",
    stage: "owners",
    obligations: ["platform"],
    source: {
      kind: "github",
      type: "github",
      repoId: 42,
      repo: "org/infra",
      sha: "a".repeat(40),
      ref: "refs/heads/main",
    },
    summary: "stage owners of plan plan-1 on stack net is open: platform",
    ...overrides,
  };
}

export function runNotifierContract(
  name: string,
  make: () => NotifierFixture | Promise<NotifierFixture>,
): void {
  const withFixture =
    (body: (f: NotifierFixture) => Promise<void>) => async () => {
      const f = await make();
      try {
        await body(f);
      } finally {
        await f.dispose?.();
      }
    };
  describe(`Notifier contract: ${name}`, () => {
    it(
      "delivers an event with its id and type",
      withFixture(async (f) => {
        await f.notifier.deliver(sampleEvent());
        const received = await f.received();
        expect(received.map((r) => r.id)).toEqual(["job-1:stage:owners"]);
        expect(received[0]?.type).toBe("stage.opened");
      }),
    );
    it(
      "is idempotent on the event id: a repeat delivers the same id, never a different event",
      withFixture(async (f) => {
        const event = sampleEvent({
          id: "job-1:gate:met",
          type: "gate.approved",
        });
        await f.notifier.deliver(event);
        await f.notifier.deliver(event);
        const received = await f.received();
        expect([...new Set(received.map((r) => r.id))]).toEqual([event.id]);
        expect(received.every((r) => r.type === "gate.approved")).toBe(true);
      }),
    );
    it(
      "fails when the backend refuses, and delivers on a retry",
      withFixture(async (f) => {
        f.failNext();
        const event = sampleEvent({ id: "job-2:finished:plan:REJECTED" });
        await expect(f.notifier.deliver(event)).rejects.toBeInstanceOf(
          NotifierError,
        );
        await f.notifier.deliver(event);
        expect((await f.received()).map((r) => r.id)).toContain(event.id);
      }),
    );
  });
}

/** The reference fake: records every delivery. */
export class MemoryNotifier implements Notifier {
  readonly events: NotificationEvent[] = [];
  private fail = 0;
  failNext(times = 1): void {
    this.fail += times;
  }
  async deliver(event: NotificationEvent): Promise<void> {
    if (this.fail > 0) {
      this.fail -= 1;
      throw new NotifierError("refused (test)", true);
    }
    if (!this.events.some((e) => e.id === event.id))
      this.events.push(structuredClone(event));
  }
}
