import { useState } from "react";
import type { AuditPage } from "../api-types.ts";
import { useResource } from "../hooks.tsx";
import { Failure, Link, Loading, type Navigate, Time } from "../ui.tsx";

export default function Audit(props: { name: string; navigate: Navigate }) {
  const [after, setAfter] = useState<string>();
  const { data, error } = useResource<AuditPage>(
    `/stacks/${encodeURIComponent(props.name)}/audit${after ? `?after=${encodeURIComponent(after)}` : ""}`,
  );
  if (!data) return error ? <Failure error={error} /> : <Loading />;
  return (
    <section>
      <h1>Audit: {props.name}</h1>
      <table>
        <tbody>
          {data.events.map((event) => (
            <tr key={event.id}>
              <td>
                <Time at={event.at} />
              </td>
              <td>{event.type}</td>
              <td>
                {event.principal.canonicalId} ({event.principal.actor})
                {event.principal.resolvedClaims?.length ? (
                  <span className="muted">
                    {" "}
                    resolved: {event.principal.resolvedClaims.join(", ")}
                  </span>
                ) : null}
              </td>
              <td>
                {event.jobId && (
                  <Link
                    to={{ page: "job", jobId: event.jobId }}
                    navigate={props.navigate}
                  >
                    {event.jobId}
                  </Link>
                )}
              </td>
              <td>
                {event.data === undefined ? "" : JSON.stringify(event.data)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {data.next && (
        <button type="button" onClick={() => setAfter(data.next)}>
          Older
        </button>
      )}
    </section>
  );
}
