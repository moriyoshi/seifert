import type { MyQueue } from "../api-types.ts";
import { useResource } from "../hooks.tsx";
import { Failure, Link, Loading, type Navigate, Status, Time } from "../ui.tsx";

export default function Queue({ navigate }: { navigate: Navigate }) {
  const { data, error } = useResource<MyQueue>("/me/queue", { pollMs: 20_000 });
  if (!data) return error ? <Failure error={error} /> : <Loading />;
  return (
    <>
      <h1>My queue</h1>
      <section>
        <h2>Waiting for my decision</h2>
        {data.approvals.length === 0 && <p className="muted">nothing</p>}
        <ul>
          {data.approvals.map((a) => (
            <li key={a.planId}>
              <Link to={{ page: "plan", planId: a.planId }} navigate={navigate}>
                {a.stack} / {a.planId}
              </Link>{" "}
              ({a.tier}): {a.obligations.join(", ")}, since{" "}
              <Time at={a.since} />
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2>Credential slots I can fill</h2>
        {data.credentials.length === 0 && <p className="muted">nothing</p>}
        <ul>
          {data.credentials.map((c) => (
            <li key={`${c.planId}/${c.slot}`}>
              <Link to={{ page: "plan", planId: c.planId }} navigate={navigate}>
                {c.stack} / {c.planId}
              </Link>
              : slot {c.slot}
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2>My queued jobs</h2>
        {data.jobs.length === 0 && <p className="muted">nothing</p>}
        <ul>
          {data.jobs.map((j) => (
            <li key={j.jobId}>
              <Link to={{ page: "job", jobId: j.jobId }} navigate={navigate}>
                {j.stack} / {j.jobId}
              </Link>{" "}
              {j.kind} <Status status={j.status} />
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
