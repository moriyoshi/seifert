/**
 * The development chat room's page script and styles (`dev-chat.ts`), served from the dashboard's
 * origin so they pass its `script-src 'self'`. Plain browser JavaScript, no build step: everything
 * a person or Seifert wrote is put on the page as text (`textContent`), never as HTML.
 */
export const CHAT_PAGE_JS = String.raw`"use strict";
const log = document.getElementById("log");
const input = document.getElementById("text");
const seen = new Set();
const plans = new Map(); // planId -> stack, from Seifert's messages
let after = 0;
let me;

const time = (at) => new Date(at).toLocaleTimeString();
function line(from, text, cls) {
  const row = document.createElement("div");
  row.className = "msg " + (cls || "");
  const who = document.createElement("span");
  who.className = "from";
  who.textContent = from;
  const body = document.createElement("span");
  body.className = "text";
  body.textContent = text;
  row.append(who, body);
  log.append(row);
  log.scrollTop = log.scrollHeight;
  return row;
}
const note = (text, cls) => line("·", text, "note " + (cls || ""));

async function api(method, path, body) {
  const response = await fetch("/api/v1" + path, {
    method,
    headers: body === undefined
      ? {}
      : { "content-type": "application/json", "x-seifert-csrf": "1" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = data.error || {};
    const issues = (error.issues || []).map((i) => i.message).join("; ");
    throw new Error((error.message || response.status) + (issues ? ": " + issues : ""));
  }
  return data;
}

/** The obligations a decision can name now: applicable, in an open stage, and the viewer's to decide. */
function decidable(view) {
  const eligible = new Set(view.eligibleObligations || []);
  if (!view.evaluation || view.job.status !== "AWAITING_APPROVAL") return [];
  return view.evaluation.stages
    .filter((s) => s.applies && (s.openedAt !== undefined || s.acceptEarly))
    .flatMap((s) => s.obligations.filter((o) => o.applies && eligible.has(o.id)).map((o) => o.id));
}

function resolvePlan(ref) {
  if (!ref) throw new Error("name a plan (its ID or the start of it)");
  if (plans.has(ref)) return ref;
  const found = [...plans.keys()].filter((id) => id.startsWith(ref));
  if (found.length === 1) return found[0];
  throw new Error(found.length ? "more than one plan starts with " + ref : "no plan " + ref + " in this room");
}

/** within: a button's stage obligations; only those of them the viewer may decide on are named. */
async function decide(decision, planRef, named, comment, within) {
  const planId = resolvePlan(planRef);
  const view = await api("GET", "/plans/" + encodeURIComponent(planId) + "/approval");
  let obligations = named.length ? named : decidable(view);
  if (within) obligations = obligations.filter((id) => within.includes(id));
  if (decision === "withdraw") {
    const mine = new Set(
      view.evaluation.stages.flatMap((s) => s.obligations)
        .filter((o) => o.approvals.some((a) => a.canonicalId === me))
        .map((o) => o.id),
    );
    obligations = (named.length ? named : [...mine]).filter((id) => mine.has(id));
  }
  if (!obligations.length)
    throw new Error((view.eligibleObligations || []).length
      ? "nothing for you to " + decision + " on plan " + planId.slice(0, 8) + " now"
      : "you are not an approver of plan " + planId.slice(0, 8) + " (no plan:approve grant, or not eligible)");
  await api("POST", "/plans/" + encodeURIComponent(planId) + "/decisions", {
    decision,
    obligations,
    planSha256: view.plan.sha256,
    fingerprints: Object.fromEntries(obligations.map((id) => [id, view.plan.obligationFingerprints[id] ?? null])),
    ...(comment ? { comment } : {}),
  });
  note("sent: " + decision + " " + obligations.join(", ") + " on plan " + planId.slice(0, 8) + " (bound to hash " + view.plan.sha256.slice(0, 12) + "...)", "ok");
}

async function status(planRef) {
  const planId = resolvePlan(planRef);
  const view = await api("GET", "/plans/" + encodeURIComponent(planId) + "/approval");
  const parts = (view.evaluation ? view.evaluation.stages : []).flatMap((s) =>
    s.obligations.filter((o) => o.applies).map((o) =>
      o.id + " " + (o.met ? "met" : "pending") + (o.approvals.length ? " (" + o.approvals.map((a) => a.canonicalId).join(", ") + ")" : "")));
  note("plan " + planId.slice(0, 8) + " on " + view.plan.stack + ": " + view.job.status +
    (view.evaluation ? ", approvals " + view.evaluation.state : "") + (parts.length ? "; " + parts.join("; ") : ""));
}

const HELP = "approve <plan> [obligation...] [: comment] | reject <plan> [obligation...] [: comment] | withdraw <plan> [obligation...] | status <plan> | help. <plan> is a plan ID or its start; without obligations, every one you may decide on.";

async function command(text) {
  const [head, ...rest] = text.split(":");
  const words = head.trim().split(/\s+/);
  const verb = words[0].toLowerCase();
  const comment = rest.join(":").trim();
  if (verb === "help") return note(HELP), true;
  if (verb === "status") return await status(words[1]), true;
  if (verb === "approve" || verb === "reject" || verb === "withdraw")
    return await decide(verb, words[1], words.slice(2), comment), true;
  return false;
}

function buttons(row, event) {
  if (event.type !== "stage.opened" || !event.planId) return;
  const bar = document.createElement("span");
  bar.className = "actions";
  for (const [label, decision] of [["Approve", "approve"], ["Reject", "reject"]]) {
    const button = document.createElement("button");
    button.textContent = label;
    button.addEventListener("click", () =>
      decide(decision, event.planId, [], "", event.obligations || [])
        .catch((error) => note(error.message, "error")));
    bar.append(button);
  }
  const link = document.createElement("a");
  link.href = "/plans/" + encodeURIComponent(event.planId);
  link.textContent = "open plan";
  bar.append(link);
  row.append(bar);
}

function render(message) {
  if (seen.has(message.id)) return;
  seen.add(message.id);
  after = Math.max(after, message.at - 1);
  const event = message.event;
  if (event && event.planId) plans.set(event.planId, event.stack);
  let text = message.text;
  if (event && event.type === "stage.opened" && event.planId)
    text += " Plan " + event.planId.slice(0, 8) + ", obligations " + (event.obligations || []).join(", ") + ".";
  const row = line(message.from + " " + time(message.at), text, message.from === "seifert" ? "bot" : message.from === me ? "mine" : "");
  if (event) buttons(row, event);
}

async function poll() {
  try {
    const response = await fetch("/_dev/chat/messages?after=" + after);
    if (response.status === 401 || response.redirected) { location.href = "/_dev/login"; return; }
    const data = await response.json();
    for (const message of data.messages) render(message);
  } catch (error) {
    /* The next poll tries again. */
  }
  setTimeout(poll, 1500);
}

document.getElementById("say").addEventListener("submit", async (submit) => {
  submit.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  try {
    const posted = await fetch("/_dev/chat/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-seifert-csrf": "1" },
      body: JSON.stringify({ text }),
    });
    if (posted.ok) render((await posted.json()).message);
    await command(text);
  } catch (error) {
    note(error.message, "error");
  }
});

(async () => {
  try {
    const who = await api("GET", "/me");
    me = who.principal.canonicalId;
    document.getElementById("me").textContent = "signed in as " + me +
      (who.recentAuth && who.recentAuth.required && !who.recentAuth.ok ? " (sign in again to decide)" : "");
  } catch (error) {
    note("not signed in: " + error.message, "error");
  }
  note(HELP);
  poll();
})();
`;

export const CHAT_PAGE_CSS = `body { margin: 0; font: 14px/1.4 system-ui, sans-serif; display: flex; flex-direction: column; height: 100vh; }
header { padding: 8px 12px; border-bottom: 1px solid #ccc; display: flex; gap: 12px; align-items: baseline; }
#me { color: #555; flex: 1; }
#log { flex: 1; overflow-y: auto; padding: 8px 12px; }
.msg { padding: 3px 0; display: flex; gap: 8px; flex-wrap: wrap; align-items: baseline; }
.from { color: #666; min-width: 11em; font-size: 12px; }
.bot .from { color: #0b5394; font-weight: 600; }
.mine .text { color: #222; font-weight: 500; }
.note .text { color: #555; font-style: italic; }
.note.error .text { color: #b00020; }
.note.ok .text { color: #1b5e20; }
.actions { display: inline-flex; gap: 6px; margin-left: 8px; }
form { display: flex; gap: 8px; padding: 8px 12px; border-top: 1px solid #ccc; }
#text { flex: 1; padding: 6px; }
`;
