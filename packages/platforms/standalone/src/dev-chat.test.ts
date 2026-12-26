import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDevChat } from "./dev-chat.js";
import { createDevProxy } from "./dev-proxy.js";

const directories: string[] = [];
afterAll(async () => {
  for (const d of directories) await rm(d, { recursive: true, force: true });
});

async function room() {
  const dir = await mkdtemp(join(tmpdir(), "seifert-chat-"));
  directories.push(dir);
  let now = 1_000;
  const chat = createDevChat({
    eventsPath: join(dir, "events.jsonl"),
    chatPath: join(dir, "chat.jsonl"),
    now: () => now,
  });
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    chat.handle(
      new Request("http://127.0.0.1/_dev/chat/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-seifert-csrf": "1",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      "alice",
    );
  const read = async (after = 0) =>
    (await (
      (await chat.handle(
        new Request(`http://127.0.0.1/_dev/chat/messages?after=${after}`),
        "bob",
      )) as Response
    ).json()) as {
      user: string;
      messages: { id: string; from: string; text: string; event?: unknown }[];
    };
  return {
    dir,
    chat,
    post,
    read,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

describe("the development chat room", () => {
  it("shows the notifier's events as Seifert's and people's messages under their names", async () => {
    const r = await room();
    await appendFile(
      join(r.dir, "events.jsonl"),
      `${JSON.stringify({
        id: "j1:stage:owners",
        type: "stage.opened",
        at: 1_500,
        stack: "demo",
        jobId: "j1",
        kind: "plan",
        phase: "plan",
        status: "AWAITING_APPROVAL",
        planId: "p1",
        stage: "owners",
        obligations: ["owners"],
        source: { kind: "s3", type: "archives" },
        summary: "stage owners of plan p1 on stack demo is open: owners",
      })}\n{"torn`,
    );
    r.tick(1_000);
    expect((await r.post({ text: "  looks\u0007 fine  " }))?.status).toBe(201);
    const shown = await r.read();
    expect(shown.user).toBe("bob");
    expect(shown.messages).toMatchObject([
      {
        id: "e:j1:stage:owners",
        from: "seifert",
        text: "stage owners of plan p1 on stack demo is open: owners",
        event: { type: "stage.opened", planId: "p1", obligations: ["owners"] },
      },
      { from: "alice", text: "looks  fine" },
    ]);
    // The event's source (repository details) is not passed on; only what the room shows.
    expect(JSON.stringify(shown.messages[0])).not.toContain("archives");
    expect((await r.read(1_500)).messages.map((m) => m.from)).toEqual([
      "alice",
    ]);
    expect(await readFile(join(r.dir, "chat.jsonl"), "utf8")).toContain(
      '"from":"alice"',
    );
  });

  it("takes a message only as a same-origin JSON write with the CSRF header", async () => {
    const r = await room();
    expect(
      (await r.post({ text: "hi" }, { "x-seifert-csrf": "" }))?.status,
    ).toBe(403);
    expect(
      (await r.post({ text: "hi" }, { "content-type": "text/plain" }))?.status,
    ).toBe(403);
    expect((await r.post({ text: " " }))?.status).toBe(400);
    expect((await r.post({ text: "x".repeat(1001) }))?.status).toBe(400);
    expect((await r.read()).messages).toEqual([]);
    // Other paths are the dashboard's.
    expect(
      await r.chat.handle(new Request("http://127.0.0.1/_dev/other"), "alice"),
    ).toBeNull();
    const page = (await r.chat.handle(
      new Request("http://127.0.0.1/_dev/chat"),
      "alice",
    )) as Response;
    expect(page.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
  });

  it("is reached only through a development proxy session", async () => {
    const r = await room();
    const proxy = await createDevProxy({
      users: { alice: { email: "alice@example.com" } },
      now: () => 100,
      pages: r.chat.handle,
    });
    const handler = proxy.handler(async () => new Response("dashboard"));
    const anonymous = await handler(
      new Request("http://127.0.0.1/_dev/chat/messages"),
    );
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get("location")).toBe("/_dev/login");
    const login = await handler(
      new Request("http://127.0.0.1/_dev/login?user=alice"),
    );
    const cookie = login.headers.get("set-cookie")?.split(";")[0] as string;
    const signedIn = await handler(
      new Request("http://127.0.0.1/_dev/chat/messages", {
        headers: { cookie },
      }),
    );
    expect(signedIn.status).toBe(200);
    expect(((await signedIn.json()) as { user: string }).user).toBe("alice");
    expect(
      await (
        await handler(new Request("http://127.0.0.1/", { headers: { cookie } }))
      ).text(),
    ).toBe("dashboard");
  });
});
