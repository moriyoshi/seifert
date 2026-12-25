import type { StackSummary } from "../api-types.ts";
import { useResource } from "../hooks.tsx";
import { Failure, Link, Loading, type Navigate } from "../ui.tsx";

export default function Stacks({ navigate }: { navigate: Navigate }) {
  const { data, error } = useResource<{ stacks: StackSummary[] }>("/stacks", {
    pollMs: 15_000,
  });
  if (!data) return error ? <Failure error={error} /> : <Loading />;
  return (
    <section>
      <h1>Stacks</h1>
      <table>
        <thead>
          <tr>
            <th>Stack</th>
            <th>Lease</th>
            <th>Queue</th>
            <th>Plans</th>
            <th>Warnings</th>
          </tr>
        </thead>
        <tbody>
          {data.stacks.map((stack) => (
            <tr key={stack.name}>
              <td>
                <Link
                  to={{ page: "stack", stack: stack.name }}
                  navigate={navigate}
                >
                  {stack.name}
                </Link>
                <div className="muted">
                  {stack.executor}, approval {stack.approval}
                  {stack.slots ? `, ${stack.slots} credential slot(s)` : ""}
                </div>
              </td>
              <td>
                {stack.lease ? (
                  <Link
                    to={{ page: "job", jobId: stack.lease.jobId }}
                    navigate={navigate}
                  >
                    {stack.lease.jobId}
                  </Link>
                ) : (
                  <span className="muted">free</span>
                )}
              </td>
              <td>{stack.queued}</td>
              <td>{stack.validPlans}</td>
              <td>
                {stack.attention && (
                  <div className="warn">
                    needs attention: {stack.attention.reason}
                  </div>
                )}
                {stack.excludedChanges ? (
                  <div className="warn">
                    {stack.excludedChanges} excluded changes pending
                  </div>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
