import { useState } from "react";
import { type ApiError, post } from "../api.ts";
import type { StackDetail } from "../api-types.ts";
import { useResource } from "../hooks.tsx";
import { summaryLine } from "../model.ts";
import {
  Failure,
  JsonBlock,
  Link,
  Loading,
  type Navigate,
  Status,
  Time,
} from "../ui.tsx";

export default function Stack(props: { name: string; navigate: Navigate }) {
  const { navigate } = props;
  const { data, error, reload } = useResource<StackDetail>(
    `/stacks/${encodeURIComponent(props.name)}`,
    { pollMs: 10_000 },
  );
  const [actionError, setActionError] = useState<ApiError>();
  if (!data) return error ? <Failure error={error} /> : <Loading />;
  const { stack } = data;
  const unlock = async () => {
    if (!confirm(`Run the force-unlock job on ${stack.name}?`)) return;
    try {
      const { job } = await post<{ job: { id: string } }>(
        `/stacks/${encodeURIComponent(stack.name)}/unlock`,
      );
      navigate({ page: "job", jobId: job.id });
    } catch (e) {
      setActionError(e as ApiError);
      reload();
    }
  };
  return (
    <>
      <h1>{stack.name}</h1>
      <p>
        <Link to={{ page: "audit", stack: stack.name }} navigate={navigate}>
          Audit
        </Link>
      </p>
      <Failure error={actionError} />
      <section>
        <h2>State</h2>
        <p>
          Lease:{" "}
          {stack.lease ? (
            <>
              <Link
                to={{ page: "job", jobId: stack.lease.jobId }}
                navigate={navigate}
              >
                {stack.lease.jobId}
              </Link>{" "}
              until <Time at={stack.lease.expiresAt} />
            </>
          ) : (
            "free"
          )}
        </p>
        {stack.lastAppliedSha && (
          <p>
            Last applied: <code>{stack.lastAppliedSha}</code>
          </p>
        )}
        {stack.excludedChanges ? (
          <p className="warn">
            {stack.excludedChanges} excluded changes pending
          </p>
        ) : null}
        {stack.attention && (
          <div className="warn">
            Needs attention ({stack.attention.reason}) since{" "}
            <Time at={stack.attention.since} />, left by{" "}
            <Link
              to={{ page: "job", jobId: stack.attention.jobId }}
              navigate={navigate}
            >
              {stack.attention.jobId}
            </Link>
            {stack.attention.unlockJobId ? (
              <> (unlock job {stack.attention.unlockJobId})</>
            ) : (
              <button type="button" onClick={unlock}>
                Unlock
              </button>
            )}
          </div>
        )}
      </section>
      <section>
        <h2>Queue</h2>
        {data.queue.length === 0 ? (
          <p className="muted">empty</p>
        ) : (
          <table>
            <tbody>
              {data.queue.map((entry) => (
                <tr key={entry.jobId}>
                  <td>
                    <Link
                      to={{ page: "job", jobId: entry.jobId }}
                      navigate={navigate}
                    >
                      {entry.jobId}
                    </Link>
                  </td>
                  <td>
                    {entry.kind} ({entry.phase})
                  </td>
                  <td>{entry.status && <Status status={entry.status} />}</td>
                  <td>{entry.requester}</td>
                  <td>
                    <Time at={entry.enqueuedAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section>
        <h2>Current plans</h2>
        {data.plans.length === 0 ? (
          <p className="muted">none</p>
        ) : (
          <table>
            <tbody>
              {data.plans.map((plan) => (
                <tr key={plan.id}>
                  <td>
                    <Link
                      to={{ page: "plan", planId: plan.id }}
                      navigate={navigate}
                    >
                      {plan.id}
                    </Link>
                  </td>
                  <td>
                    <Status status={plan.status} />
                  </td>
                  <td>{summaryLine(plan.summary)}</td>
                  <td>
                    <Time at={plan.createdAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section>
        <h2>Configuration (read only)</h2>
        <JsonBlock value={data.config} />
      </section>
    </>
  );
}
