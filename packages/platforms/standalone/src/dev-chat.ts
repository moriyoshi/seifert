/**
 * The standalone platform's development chat room: a channel on the dashboard's origin, behind
 * the development proxy, for trying approvals the way a chat integration would offer them. It is
 * for the local demo only, like the proxy (the `dev` preset).
 *
 * - Seifert's messages are the notifier's events: what `notifier-local-events` appended to
 *   `<stateDirectory>/events.jsonl` (stage opened, decision recorded, gate ended, job finished).
 *   Nothing else can post as Seifert.
 * - People's messages are appended to `<stateDirectory>/chat.jsonl` under the signed-in user's
 *   name (the proxy's session), so everyone in the room sees them.
 * - Decisions are not made here. The page sends them to the dashboard's own API
 *   (`/api/v1/plans/{planId}/decisions`) as the signed-in user, bound to the plan hash and
 *   fingerprints it read, with the CSRF header; the API applies its eligibility, separation of
 *   duties and recent sign-in rules as for the dashboard. The recorded decision comes back as
 *   Seifert's `decision.recorded` message.
 */
import { appendFile, readFile } from "node:fs/promises";
import type { NotificationEvent } from "@moriyoshi/seifert-core";
import { CHAT_PAGE_CSS, CHAT_PAGE_JS } from "./dev-chat-assets.js";

export interface ChatMessage {
  id: string;
  at: number;
  /** `seifert` for an event, otherwise the dev user who wrote it. */
  from: string;
  text: string;
  /** The event behind one of Seifert's messages. */
  event?: Pick<
    NotificationEvent,
    | "type"
    | "stack"
    | "jobId"
    | "kind"
    | "phase"
    | "status"
    | "planId"
    | "stage"
    | "obligations"
    | "decision"
  >;
}

export interface DevChat {
  /** Answers `/_dev/chat` and below for a signed-in user, or `null` for any other path. */
  handle(request: Request, user: string): Promise<Response | null>;
}

const MAX_TEXT = 1000;
const MAX_MESSAGES = 500;

async function lines(path: string): Promise<unknown[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  const out: unknown[] = [];
  for (const line of text.split("\n"))
    if (line.trim())
      try {
        out.push(JSON.parse(line));
      } catch {
        /* A torn last line: ignored. */
      }
  return out;
}

function eventMessage(raw: unknown): ChatMessage | null {
  const e = raw as Partial<NotificationEvent> | null;
  if (!e || typeof e.id !== "string" || typeof e.at !== "number") return null;
  if (typeof e.summary !== "string" || typeof e.type !== "string") return null;
  return {
    id: `e:${e.id}`,
    at: e.at,
    from: "seifert",
    text: e.summary,
    event: {
      type: e.type,
      stack: e.stack as string,
      jobId: e.jobId as string,
      kind: e.kind as NotificationEvent["kind"],
      phase: e.phase as NotificationEvent["phase"],
      status: e.status as NotificationEvent["status"],
      ...(e.planId ? { planId: e.planId } : {}),
      ...(e.stage ? { stage: e.stage } : {}),
      ...(e.obligations ? { obligations: [...e.obligations] } : {}),
      ...(e.decision ? { decision: { ...e.decision } } : {}),
    },
  };
}

function personMessage(raw: unknown): ChatMessage | null {
  const m = raw as Partial<ChatMessage> | null;
  if (
    !m ||
    typeof m.id !== "string" ||
    typeof m.at !== "number" ||
    typeof m.from !== "string" ||
    typeof m.text !== "string"
  )
    return null;
  return { id: m.id, at: m.at, from: m.from, text: m.text };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Seifert chat (development)</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/_dev/chat/app.css">
</head>
<body>
<header><strong>#seifert-approvals</strong> <span id="me"></span> <a href="/">dashboard</a> <a href="/_dev/login">switch user</a></header>
<main id="log" aria-live="polite"></main>
<form id="say"><input id="text" autocomplete="off" maxlength="${MAX_TEXT}" placeholder="Message, or: approve <plan> [obligation...] [: comment], reject ..., withdraw ..., status <plan>, help"><button>Send</button></form>
<script src="/_dev/chat/app.js"></script>
</body>
</html>
`;

export function createDevChat(options: {
  /** The notifier's events (`notifier-local-events`). */
  eventsPath: string;
  /** Where people's messages are kept. */
  chatPath: string;
  /** Epoch milliseconds. */
  now: () => number;
}): DevChat {
  let seq = 0;
  async function messages(after: number): Promise<ChatMessage[]> {
    const all = [
      ...(await lines(options.eventsPath)).map(eventMessage),
      ...(await lines(options.chatPath)).map(personMessage),
    ].filter((m): m is ChatMessage => m !== null && m.at > after);
    all.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    return all.slice(-MAX_MESSAGES);
  }
  return {
    async handle(request, user) {
      const url = new URL(request.url);
      if (url.pathname === "/_dev/chat" && request.method === "GET")
        return new Response(PAGE, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy":
              "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
          },
        });
      if (url.pathname === "/_dev/chat/app.js")
        return new Response(CHAT_PAGE_JS, {
          headers: { "content-type": "text/javascript; charset=utf-8" },
        });
      if (url.pathname === "/_dev/chat/app.css")
        return new Response(CHAT_PAGE_CSS, {
          headers: { "content-type": "text/css; charset=utf-8" },
        });
      if (url.pathname !== "/_dev/chat/messages") return null;
      if (request.method === "GET") {
        const after = Number(url.searchParams.get("after") ?? "0");
        return json({
          user,
          messages: await messages(Number.isFinite(after) ? after : 0),
        });
      }
      if (request.method !== "POST")
        return json({ error: "method not allowed" }, 405);
      // As the dashboard's writes: a same-origin JSON request with the CSRF header.
      if (
        request.headers.get("x-seifert-csrf") !== "1" ||
        !(request.headers.get("content-type") ?? "").startsWith(
          "application/json",
        )
      )
        return json({ error: "csrf-required" }, 403);
      let text: unknown;
      try {
        text = ((await request.json()) as { text?: unknown }).text;
      } catch {
        return json({ error: "a JSON body with text" }, 400);
      }
      if (typeof text !== "string")
        return json({ error: "a JSON body with text" }, 400);
      // Control characters and surrounding space go; what is left is shown as text, never HTML.
      const clean = Array.from(text)
        .map((c) => (c < " " || c === "\u007f" ? " " : c))
        .join("")
        .trim();
      if (!clean || clean.length > MAX_TEXT)
        return json({ error: `a message of 1 to ${MAX_TEXT} characters` }, 400);
      const message: ChatMessage = {
        id: `m:${options.now()}-${++seq}`,
        at: options.now(),
        from: user,
        text: clean,
      };
      await appendFile(options.chatPath, `${JSON.stringify(message)}\n`, {
        mode: 0o600,
      });
      return json({ message }, 201);
    },
  };
}
