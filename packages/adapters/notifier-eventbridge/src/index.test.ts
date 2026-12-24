import { NotifierError, validateDeployment } from "@moriyoshi/seifert-core";
import {
  exampleDeployment,
  runNotifierContract,
  sampleEvent,
} from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { create, eventBridgeNotifier } from "./index.js";

const BUS = "arn:aws:events:ap-northeast-1:111111111111:event-bus/demo-events";
const credentials = () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
});

/** A fake EventBridge JSON 1.1 endpoint: records entries, refuses on demand. */
function fakeEvents() {
  const entries: Record<string, unknown>[] = [];
  const requests: { target: string | null; authorization: string | null }[] =
    [];
  let fail: "http" | "entry" | undefined;
  const fetchImpl = (async (_url: URL | string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    requests.push({
      target: headers.get("x-amz-target"),
      authorization: headers.get("authorization"),
    });
    if (fail === "http") {
      fail = undefined;
      return new Response(JSON.stringify({ __type: "AccessDeniedException" }), {
        status: 400,
      });
    }
    const body = JSON.parse(String(init.body)) as {
      Entries: Record<string, unknown>[];
    };
    if (fail === "entry") {
      fail = undefined;
      return Response.json({
        FailedEntryCount: 1,
        Entries: [{ ErrorCode: "ThrottlingException", ErrorMessage: "slow" }],
      });
    }
    entries.push(...body.Entries);
    return Response.json({
      FailedEntryCount: 0,
      Entries: body.Entries.map((_, i) => ({
        EventId: `e${entries.length + i}`,
      })),
    });
  }) as typeof fetch;
  return {
    entries,
    requests,
    fetch: fetchImpl,
    fail: (how: "http" | "entry") => {
      fail = how;
    },
  };
}

runNotifierContract("notifier-eventbridge", () => {
  const events = fakeEvents();
  const notifier = create(
    { busArn: BUS },
    { fetch: events.fetch, credentials, sleep: async () => {} },
  );
  return {
    notifier,
    received: async () =>
      events.entries.map((entry) => {
        const detail = JSON.parse(String(entry.Detail)) as {
          id: string;
          type: string;
        };
        return { id: detail.id, type: detail.type };
      }),
    failNext: () => events.fail("entry"),
  };
});

describe("notifier-eventbridge", () => {
  it("puts one signed entry on the bus with the event as its detail", async () => {
    const events = fakeEvents();
    const notifier = create(
      { busArn: BUS, source: "seifert.demo" },
      { fetch: events.fetch, credentials },
    );
    await notifier.deliver(sampleEvent());
    expect(events.requests[0]?.target).toBe("AWSEvents.PutEvents");
    expect(events.requests[0]?.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ap-northeast-1\/events\/aws4_request/,
    );
    expect(events.entries[0]).toMatchObject({
      Source: "seifert.demo",
      DetailType: "seifert.stage.opened",
      EventBusName: BUS,
    });
  });

  it("treats a refusal EventBridge will repeat as not retryable", async () => {
    const events = fakeEvents();
    const notifier = create(
      { busArn: BUS },
      { fetch: events.fetch, credentials, sleep: async () => {} },
    );
    events.fail("http");
    const error = await notifier.deliver(sampleEvent()).catch((e) => e);
    expect(error).toBeInstanceOf(NotifierError);
    expect((error as NotifierError).retryable).toBe(false);
  });

  it("validates in the example deployment and derives the publish grant", () => {
    const deployment = exampleDeployment();
    deployment.notifier = eventBridgeNotifier();
    expect(validateDeployment(deployment)).toEqual([]);
    expect(() => create({ busArn: "arn:aws:sns:x" } as never)).toThrow();
  });
});
