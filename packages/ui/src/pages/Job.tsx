import { useEffect, useState } from "react";
import { type ApiError, get, post } from "../api.ts";
import type {
  Approval,
  JobDetail,
  LogPage,
  Progress,
  ProgressEntry,
} from "../api-types.ts";
import { useResource } from "../hooks.tsx";
import { checksOf, excludedOf, TERMINAL, timeline } from "../model.ts";
import { Failure, Link, Loading, type Navigate, Status, Time } from "../ui.tsx";

/** The runner's progress by cursor polling: only entries after the cursor are fetched. */
function useProgress(jobId: string): ProgressEntry[] {
  const [entries, setEntries] = useState<ProgressEntry[]>([]);
  useEffect(() => {
    let stop = false;
    let cursor = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setEntries([]);
    const poll = async () => {
      try {
        const page = await get<Progress>(
          `/jobs/${encodeURIComponent(jobId)}/progress?after=${cursor}`,
        );
        if (stop) return;
        cursor = page.next;
        if (page.progress.length) setEntries((e) => [...e, ...page.progress]);
        if (!page.done) timer = setTimeout(poll, 3000);
      } catch {
        if (!stop) timer = setTimeout(poll, 10_000);
      }
    };
    void poll();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [jobId]);
  return entries;
}

function Log({ jobId, phase }: { jobId: string; phase: "plan" | "apply" }) {
  const [pages, setPages] = useState<LogPage[]>([]);
  const [error, setError] = useState<ApiError>();
  const load = async (offset: number) => {
    try {
      const page = await get<LogPage>(
        `/jobs/${encodeURIComponent(jobId)}/log?phase=${phase}&offset=${offset}`,
      );
      setPages((p) => (offset === 0 ? [page] : [...p, page]));
    } catch (e) {
      setError(e as ApiError);
    }
  };
  const last = pages.at(-1);
  return (
    <div>
      <Failure error={error} />
      {pages.length === 0 ? (
        <button type="button" onClick={() => load(0)}>
          Show the {phase} log
        </button>
      ) : last && !last.available ? (
        <p className="muted">The {phase} log is written when the run ends.</p>
      ) : (
        <>
          <pre className="log">{pages.map((p) => p.text).join("")}</pre>
          {last?.next !== undefined && (
            <button type="button" onClick={() => load(last.next as number)}>
              More
            </button>
          )}
        </>
      )}
    </div>
  );
}

export default function Job(props: { id: string; navigate: Navigate }) {
  const { navigate } = props;
  const { data, error, reload } = useResource<JobDetail>(
    `/jobs/${encodeURIComponent(props.id)}`,
    { pollMs: 5000, poll: (d) => !TERMINAL.has(d.job.status) },
  );
  const progress = useProgress(props.id);
  const [actionError, setActionError] = useState<ApiError>();
  // A gated plan's decisions, for the managed reviewers' verdicts in the timeline (S11a).
  const gated = data?.job.gate && data.job.planId ? data.job.planId : undefined;
  const approval = useResource<Approval>(
    gated ? `/plans/${encodeURIComponent(gated)}/approval` : undefined,
    {
      pollMs: 10_000,
      poll: (a) => a.job.status === "AWAITING_APPROVAL",
    },
  );
  if (!data) return error ? <Failure error={error} /> : <Loading />;
  const { job, runner } = data;
  const cancel = async () => {
    if (!confirm(`Cancel job ${job.id}?`)) return;
    try {
      await post(`/jobs/${encodeURIComponent(job.id)}/cancel`, {});
    } catch (e) {
      setActionError(e as ApiError);
    }
    reload();
  };
  const phases = (["plan", "apply"] as const).filter((p) => runner.reports[p]);
  return (
    <>
      <h1>
        Job {job.id} <Status status={job.status} />
      </h1>
      <p>
        {job.kind} on{" "}
        <Link to={{ page: "stack", stack: job.stack }} navigate={navigate}>
          {job.stack}
        </Link>
        {job.planId && (
          <>
            , plan{" "}
            <Link to={{ page: "plan", planId: job.planId }} navigate={navigate}>
              {job.planId}
            </Link>
          </>
        )}
        {job.sha && (
          <>
            , commit <code>{job.sha}</code>
          </>
        )}
      </p>
      <Failure error={actionError} />
      {!TERMINAL.has(job.status) && !job.cancelRequested && (
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      )}
      <section>
        <h2>Timeline</h2>
        <table>
          <tbody>
            {timeline(job, progress, approval.data?.decisions).map((entry) => (
              <tr key={`${entry.at}-${entry.label}-${entry.detail ?? ""}`}>
                <td>
                  <Time at={entry.at} />
                </td>
                <td>{entry.label}</td>
                <td>{entry.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {phases.map((phase) => {
        const report = runner.reports[phase];
        const checks = checksOf(report?.report);
        const excluded = excludedOf(report?.report);
        return (
          <section key={phase}>
            <h2>
              {phase} run: <Status status={report?.status ?? "?"} />
            </h2>
            {report?.lock?.mayBeHeld && (
              <p className="warn">
                The state lock may still be held ({report.lock.id ?? "no ID"}).
              </p>
            )}
            <h3>Checks</h3>
            <ul>
              {checks.map((check) => (
                <li key={check.path} className={check.passed ? "met" : "unmet"}>
                  {check.passed ? "passed" : "failed"} <code>{check.path}</code>{" "}
                  {check.message}
                </li>
              ))}
            </ul>
            {excluded.length > 0 && (
              <>
                <h3>Excluded changes</h3>
                <ul>
                  {excluded.map((e) => (
                    <li key={e.address}>
                      <code>{e.address}</code> ({e.action}): {e.reason}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <Log jobId={job.id} phase={phase} />
          </section>
        );
      })}
      {runner.warnings.length > 0 && (
        <section>
          <h2>Warnings</h2>
          <pre className="json">{JSON.stringify(runner.warnings, null, 2)}</pre>
        </section>
      )}
    </>
  );
}
