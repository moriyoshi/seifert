import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/seifert-aws-signing";
import {
  type Logger,
  type NotificationEvent,
  type Notifier,
  NotifierError,
} from "@moriyoshi/seifert-core";

export interface EventBridgeNotifierOptions {
  region: string;
  /** An EventBridge endpoint origin (`https://events.<region>.amazonaws.com` by default). */
  endpoint: string;
  /** The bus's name or ARN. */
  bus: string;
  source: string;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  requestTimeoutMs?: number;
  overallTimeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Logger;
}

/** EventBridge's limit on one entry (the whole `PutEvents` entry, 256 KB). */
const MAX_ENTRY_BYTES = 256 * 1024;
const PERMANENT = new Set([
  "AccessDeniedException",
  "ValidationException",
  "ResourceNotFoundException",
  "MalformedDetail",
  "InvalidArgument",
  "NotAuthorizedForSourceException",
  "NotAuthorizedForDetailTypeException",
]);

/**
 * Seifert's events on an EventBridge bus: one `PutEvents` entry per event (`AWSEvents.PutEvents`,
 * JSON 1.1 over fetch with SigV4, no AWS SDK), `DetailType` the event's type and `Detail` the
 * event itself. EventBridge does not deduplicate, so a redelivered event arrives again with the
 * same `detail.id`; consumers dedupe on it (at least once, ARCHITECTURE.md "Ports"). A failed
 * entry (`FailedEntryCount`) is an error the workflow retries, unless EventBridge says it can
 * never succeed.
 */
export class EventBridgeNotifier implements Notifier {
  constructor(private readonly options: EventBridgeNotifierOptions) {}

  async deliver(event: NotificationEvent): Promise<void> {
    const detail = JSON.stringify(event);
    const entry = {
      Source: this.options.source,
      DetailType: `seifert.${event.type}`,
      Detail: detail,
      EventBusName: this.options.bus,
      Time: Math.floor(event.at / 1000),
    };
    if (
      new TextEncoder().encode(JSON.stringify(entry)).length > MAX_ENTRY_BYTES
    )
      throw new NotifierError(
        "the event is larger than EventBridge accepts",
        false,
      );
    let response: Response;
    try {
      response = await awsRequest({
        service: "events",
        region: this.options.region,
        url: `${this.options.endpoint}/`,
        method: "POST",
        body: JSON.stringify({ Entries: [entry] }),
        protocol: "json",
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": "AWSEvents.PutEvents",
        },
        credentials: this.options.credentials,
        fetch: this.options.fetch,
        sleep: this.options.sleep,
        random: this.options.random,
        requestTimeoutMs: this.options.requestTimeoutMs,
        overallTimeoutMs: this.options.overallTimeoutMs,
      });
    } catch (error) {
      if (!(error instanceof AwsRequestError)) throw error;
      this.options.logger?.warn("EventBridge PutEvents failed", {
        code: error.code,
        status: error.status,
      });
      throw new NotifierError(
        `EventBridge refused the event${error.code ? ` (${error.code})` : ""}`,
        !(error.code && PERMANENT.has(error.code)),
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new NotifierError("EventBridge answered without JSON", true);
    }
    const data = body as {
      FailedEntryCount?: number;
      Entries?: { EventId?: string; ErrorCode?: string }[];
    };
    if ((data.FailedEntryCount ?? 0) > 0 || !data.Entries?.[0]?.EventId) {
      const code = data.Entries?.[0]?.ErrorCode;
      throw new NotifierError(
        `EventBridge did not accept the event${code ? ` (${code})` : ""}`,
        !(code && PERMANENT.has(code)),
      );
    }
  }
}
