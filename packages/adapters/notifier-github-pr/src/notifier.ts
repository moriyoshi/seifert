import {
  type Clock,
  type Logger,
  type NotificationEvent,
  type Notifier,
  NotifierError,
} from "@moriyoshi/seifert-core";
import { appJwt, importAppPrivateKey } from "./app-jwt.js";

export interface GithubPrNotifierOptions {
  appId: string | number;
  installationId: number;
  apiUrl: string;
  context: string;
  targetUrl?: string;
  privateKey: () => Promise<string>;
  requestTimeoutMs: number;
  fetch: typeof fetch;
  clock: Clock;
  logger?: Logger;
}

type StatusState = "pending" | "success" | "failure" | "error";

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const REMEMBERED = 1024;

/** The commit status an event sets: approval events on `<context>/<stack>/approval`. */
export function statusOf(
  event: NotificationEvent,
  context: string,
): { state: StatusState; context: string; description: string } {
  const approval = `${context}/${event.stack}/approval`;
  const clip = (text: string) =>
    text.length > 140 ? `${text.slice(0, 139)}…` : text;
  switch (event.type) {
    case "stage.opened":
      return {
        state: "pending",
        context: approval,
        description: clip(
          `awaiting approval: ${event.stage} (${(event.obligations ?? []).join(", ")})`,
        ),
      };
    case "decision.recorded":
      return {
        state: "pending",
        context: approval,
        description: clip(
          `${event.decision?.decision ?? "decision"} by ${event.decision?.canonicalId ?? "?"}: ${(event.obligations ?? []).join(", ")}`,
        ),
      };
    case "gate.approved":
      return { state: "success", context: approval, description: "approved" };
    case "gate.rejected":
      return { state: "failure", context: approval, description: "rejected" };
    case "gate.expired":
      return {
        state: "error",
        context: approval,
        description: "approval expired",
      };
    case "job.finished":
      return {
        state: event.status === "SUCCEEDED" ? "success" : "failure",
        context: `${context}/${event.stack}/${event.kind}`,
        description: clip(`${event.kind} job ${event.jobId}: ${event.status}`),
      };
  }
}

/**
 * Approval and job events as GitHub commit statuses on the pinned commit (ARCHITECTURE.md,
 * "Ports"; outbound only: nothing on GitHub is read back as a decision). The App's installation
 * token is minted for the one repository with `statuses: write` only, and refused if GitHub grants
 * more. Statuses are idempotent by nature: a context shows its latest state, so a repeated event
 * sets the same state again; the notifier also skips an event id it has delivered already.
 * Events of jobs without a GitHub source are not delivered anywhere.
 */
export class GithubPrNotifier implements Notifier {
  private key: Promise<CryptoKey> | undefined;
  private readonly tokens = new Map<
    number,
    { token: string; expiresAt: number }
  >();
  private readonly delivered: string[] = [];

  constructor(private readonly options: GithubPrNotifierOptions) {}

  async deliver(event: NotificationEvent): Promise<void> {
    const source = event.source;
    if (
      source?.kind !== "github" ||
      source.repoId === undefined ||
      !source.repo ||
      !source.sha
    )
      return;
    if (!REPO.test(source.repo) || !SHA.test(source.sha))
      throw new NotifierError(
        "the event's repository or commit is malformed",
        false,
      );
    if (this.delivered.includes(event.id)) return;
    const status = statusOf(event, this.options.context);
    const token = await this.token(source.repoId);
    const targetUrl = this.options.targetUrl
      ?.replaceAll("{jobId}", encodeURIComponent(event.jobId))
      .replaceAll("{planId}", encodeURIComponent(event.planId ?? ""));
    const response = await this.request(
      `/repos/${source.repo}/statuses/${source.sha}`,
      token,
      {
        state: status.state,
        context: status.context,
        description: status.description,
        ...(targetUrl ? { target_url: targetUrl } : {}),
      },
      { "x-seifert-event-id": event.id, "x-seifert-event-type": event.type },
    );
    if (response.status === 401) this.tokens.delete(source.repoId);
    if (response.status !== 201)
      throw new NotifierError(
        `GitHub refused the commit status (${response.status})`,
        response.status === 401 ||
          response.status === 429 ||
          response.status >= 500,
      );
    this.delivered.push(event.id);
    if (this.delivered.length > REMEMBERED) this.delivered.shift();
  }

  private async request(
    path: string,
    token: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const abort = new AbortController();
    const timer = setTimeout(
      () => abort.abort(),
      this.options.requestTimeoutMs,
    );
    try {
      return await this.options.fetch(`${this.options.apiUrl}${path}`, {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "seifert",
          "x-github-api-version": "2022-11-28",
          ...headers,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: abort.signal,
      });
    } catch {
      throw new NotifierError("GitHub could not be reached", true);
    } finally {
      clearTimeout(timer);
    }
  }

  /** An installation token for one repository with `statuses: write`, cached until near expiry. */
  private async token(repoId: number): Promise<string> {
    const cached = this.tokens.get(repoId);
    const now = this.options.clock.now();
    if (cached && cached.expiresAt - 5 * 60_000 > now) return cached.token;
    this.key ??= this.options.privateKey().then(importAppPrivateKey);
    let key: CryptoKey;
    try {
      key = await this.key;
    } catch (error) {
      this.key = undefined;
      throw new NotifierError(
        `the notifier App's private key is unusable: ${error instanceof Error ? error.message : "unknown"}`,
        true,
      );
    }
    const jwt = await appJwt(key, this.options.appId, now);
    const response = await this.request(
      `/app/installations/${this.options.installationId}/access_tokens`,
      jwt,
      { repository_ids: [repoId], permissions: { statuses: "write" } },
    );
    if (response.status !== 201)
      throw new NotifierError(
        `GitHub refused the installation token (${response.status})`,
        response.status === 429 || response.status >= 500,
      );
    const data = (await response.json().catch(() => ({}))) as {
      token?: unknown;
      expires_at?: unknown;
      permissions?: Record<string, unknown>;
    };
    const expiresAt =
      typeof data.expires_at === "string"
        ? Date.parse(data.expires_at)
        : Number.NaN;
    if (
      typeof data.token !== "string" ||
      data.token.length < 16 ||
      !Number.isFinite(expiresAt)
    )
      throw new NotifierError("GitHub's installation token is malformed", true);
    for (const [name, level] of Object.entries(data.permissions ?? {}))
      if (
        !(
          (name === "statuses" && level === "write") ||
          (name === "metadata" && level === "read")
        )
      )
        throw new NotifierError(
          `GitHub granted ${name}: ${String(level)}; only statuses: write was requested`,
          false,
        );
    this.tokens.set(repoId, { token: data.token, expiresAt });
    return data.token;
  }
}
