import type { ReactNode } from "react";
import type { ApiError } from "./api.ts";
import type { Route } from "./model.ts";
import { routePath } from "./model.ts";

export type Navigate = (route: Route) => void;

export function Link(props: {
  to: Route;
  navigate: Navigate;
  children: ReactNode;
}) {
  return (
    <a
      href={routePath(props.to)}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button)
          return;
        event.preventDefault();
        props.navigate(props.to);
      }}
    >
      {props.children}
    </a>
  );
}

export function Failure({ error }: { error?: ApiError }) {
  if (!error) return null;
  return (
    <div className="failure" role="alert">
      <strong>{error.code}</strong>: {error.message}
      {error.issues.length > 0 && (
        <ul>
          {error.issues.map((issue) => (
            <li key={`${issue.path}:${issue.message}`}>
              <code>{issue.path}</code>: {issue.message}
            </li>
          ))}
        </ul>
      )}
      {error.code === "reauthentication-required" && (
        <p>Sign in again through the identity-aware proxy, then retry.</p>
      )}
    </div>
  );
}

export function Loading() {
  return <p className="muted">Loading...</p>;
}

export function Status({ status }: { status: string }) {
  return (
    <span className={`status status-${status.toLowerCase()}`}>{status}</span>
  );
}

export function Time({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>;
}

export function JsonBlock({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}
