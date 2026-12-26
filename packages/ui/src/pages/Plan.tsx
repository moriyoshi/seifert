import { useState } from "react";
import { type ApiError, get, post } from "../api.ts";
import type {
  Approval,
  ChangesPage,
  ChangeView,
  DecisionView,
  DropCode,
  PlanDetail,
} from "../api-types.ts";
import { useNow, useResource } from "../hooks.tsx";
import {
  abstainedReviewers,
  decidableObligations,
  decisionBody,
  groupByModule,
  groupByObligation,
  reviewSummary,
  show,
  slotStatus,
  summaryLine,
  withdrawableObligations,
} from "../model.ts";
import {
  Failure,
  JsonBlock,
  Link,
  Loading,
  type Navigate,
  Status,
  Time,
} from "../ui.tsx";

function Changes({ planId }: { planId: string }) {
  const [changes, setChanges] = useState<ChangeView[]>();
  const [next, setNext] = useState<number>();
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<ApiError>();
  const [by, setBy] = useState<"module" | "obligation">("module");
  const load = async (after: number) => {
    try {
      const page = await get<ChangesPage>(
        `/plans/${encodeURIComponent(planId)}/changes?after=${after}`,
      );
      setChanges((c) => [...(after ? (c ?? []) : []), ...page.changes]);
      setNext(page.next);
      setTotal(page.total);
    } catch (e) {
      setError(e as ApiError);
    }
  };
  if (!changes)
    return (
      <>
        <Failure error={error} />
        <button type="button" onClick={() => load(0)}>
          Show the changes
        </button>
      </>
    );
  const groups =
    by === "module" ? groupByModule(changes) : groupByObligation(changes);
  return (
    <div>
      <p>
        {changes.length} of {total} changing instances, grouped by{" "}
        <select value={by} onChange={(e) => setBy(e.target.value as typeof by)}>
          <option value="module">module</option>
          <option value="obligation">obligation</option>
        </select>
        ; sensitive values are masked.
      </p>
      {groups.map(([group, list]) => (
        <details key={group} open>
          <summary>
            {group || "(root module)"} ({list.length})
          </summary>
          {list.map((change) => (
            <details key={`${group}/${change.address}`}>
              <summary>
                <span className={`kind-${change.kind}`}>{change.kind}</span>{" "}
                <code>{change.address}</code>
                {change.obligations.length > 0 && (
                  <span className="muted">
                    {" "}
                    [{change.obligations.join(", ")}]
                  </span>
                )}
              </summary>
              <table>
                <tbody>
                  <tr>
                    <th>before</th>
                    <th>after</th>
                  </tr>
                  <tr>
                    <td>
                      <pre className="json">{show(change.before)}</pre>
                    </td>
                    <td>
                      <pre className="json">{show(change.after)}</pre>
                    </td>
                  </tr>
                </tbody>
              </table>
            </details>
          ))}
        </details>
      ))}
      {next !== undefined && (
        <button type="button" onClick={() => load(next)}>
          More
        </button>
      )}
    </div>
  );
}

function Decide({
  approval,
  viewer,
  done,
}: {
  approval: Approval;
  viewer: string | undefined;
  done: () => void;
}) {
  const obligations = decidableObligations(approval);
  const withdrawable = withdrawableObligations(approval, viewer);
  const [chosen, setChosen] = useState<string[]>(obligations);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<ApiError>();
  if (obligations.length === 0) return null;
  const send = async (decision: "approve" | "reject" | "withdraw") => {
    // A withdrawal names only what the viewer approved.
    const named =
      decision === "withdraw"
        ? chosen.filter((id) => withdrawable.includes(id))
        : chosen;
    if (!named.length) return;
    try {
      await post(
        `/plans/${encodeURIComponent(approval.plan.id)}/decisions`,
        decisionBody(approval, decision, named, comment || undefined),
      );
      setError(undefined);
    } catch (e) {
      setError(e as ApiError);
    }
    done();
  };
  return (
    <div>
      <h3>Decide</h3>
      <p className="muted">
        Bound to plan hash <code>{approval.plan.sha256.slice(0, 16)}...</code>{" "}
        and the fingerprints shown here; a changed plan is refused.
      </p>
      {obligations.map((id) => (
        <label key={id} className="choice">
          <input
            type="checkbox"
            checked={chosen.includes(id)}
            onChange={(e) =>
              setChosen((c) =>
                e.target.checked ? [...c, id] : c.filter((x) => x !== id),
              )
            }
          />{" "}
          {id}
        </label>
      ))}
      <div>
        <input
          placeholder="comment (optional)"
          value={comment}
          maxLength={2048}
          onChange={(e) => setComment(e.target.value)}
        />
      </div>
      <button type="button" onClick={() => send("approve")}>
        Approve
      </button>
      <button type="button" onClick={() => send("reject")}>
        Reject
      </button>
      {withdrawable.length > 0 && (
        <button
          type="button"
          disabled={!chosen.some((id) => withdrawable.includes(id))}
          title={`withdraws your approval of ${withdrawable.join(", ")}`}
          onClick={() => send("withdraw")}
        >
          Withdraw my approval
        </button>
      )}
      <Failure error={error} />
    </div>
  );
}

function Slots({ approval }: { approval: Approval }) {
  const now = useNow();
  const [codes, setCodes] = useState<Record<string, DropCode>>({});
  const [error, setError] = useState<ApiError>();
  if (approval.credentials.length === 0) return null;
  const taking =
    approval.job.status === "AWAITING_APPROVAL" ||
    approval.job.status === "AWAITING_CREDENTIALS";
  const issue = async (slot: string) => {
    try {
      const code = await post<DropCode>(
        `/plans/${encodeURIComponent(approval.plan.id)}/drop-codes`,
        {
          slot,
        },
      );
      setCodes((c) => ({ ...c, [slot]: code }));
    } catch (e) {
      setError(e as ApiError);
    }
  };
  return (
    <section>
      <h2>Credential slots</h2>
      <Failure error={error} />
      <table>
        <tbody>
          {approval.credentials.map((slot) => {
            const status = slotStatus(slot, now);
            const code = codes[slot.slot];
            return (
              <tr key={slot.slot}>
                <td>{slot.slot}</td>
                <td>
                  {slot.mode} in {slot.accountId}
                </td>
                <td className={status.urgent ? "warn" : ""}>{status.label}</td>
                <td>{slot.principal?.canonicalId}</td>
                <td>
                  {taking &&
                    (code && code.expiresAt > now ? (
                      <div>
                        Run where your credentials are (valid{" "}
                        {Math.max(0, Math.floor((code.expiresAt - now) / 1000))}{" "}
                        s, once):
                        <br />
                        <code className="drop">{code.command}</code>
                      </div>
                    ) : (
                      <button type="button" onClick={() => issue(slot.slot)}>
                        Lend with the CLI
                      </button>
                    ))}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

/** A managed reviewer's verdict (S11a), marked as an AI's; its text is the reviewer's, shown as text. */
function Verdict({ decision }: { decision: DecisionView }) {
  const review = decision.review;
  if (!review) return null;
  return (
    <div className="verdict">
      <strong>{reviewSummary(decision)}</strong>
      <p>{review.rationale}</p>
      {review.abstain?.detail && (
        <p className="muted">{review.abstain.detail}</p>
      )}
      {review.findings.length > 0 && (
        <ul>
          {review.findings.map((f) => (
            <li key={`${f.severity}-${f.address ?? ""}-${f.message}`}>
              [{f.severity}] {f.address && <code>{f.address}</code>} {f.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function Plan(props: {
  id: string;
  /** The signed-in principal's canonical ID (`/me`). */
  viewer: string | undefined;
  navigate: Navigate;
}) {
  const { navigate } = props;
  const path = `/plans/${encodeURIComponent(props.id)}`;
  const detail = useResource<PlanDetail>(path);
  const approval = useResource<Approval>(`${path}/approval`, {
    pollMs: 10_000,
  });
  const now = useNow();
  if (!detail.data)
    return detail.error ? <Failure error={detail.error} /> : <Loading />;
  const { plan, job, policy } = detail.data;
  const a = approval.data;
  // The approval view is polled; a failed poll keeps its old data, so take the newer of the two.
  const status =
    a && a.job.updatedAt >= job.updatedAt ? a.job.status : job.status;
  // A decision arms the plan asynchronously: look again shortly after, not only at the next poll.
  const decided = () => {
    approval.reload();
    detail.reload();
    setTimeout(approval.reload, 2000);
  };
  return (
    <>
      <h1>
        Plan {plan.id} <Status status={status} />
      </h1>
      <p>
        <Link to={{ page: "stack", stack: plan.stack }} navigate={navigate}>
          {plan.stack}
        </Link>
        , job{" "}
        <Link to={{ page: "job", jobId: plan.jobId }} navigate={navigate}>
          {plan.jobId}
        </Link>
        , made <Time at={plan.createdAt} />
        {plan.current ? "" : " (stale)"}. {summaryLine(plan.summary)}
      </p>
      <Failure error={approval.error} />
      {a?.evaluation && (
        <section>
          <h2>
            Approvals: {a.evaluation.state} (tier {a.evaluation.tier}
            {a.evaluation.humanRequired ? ", a human approval is required" : ""}
            )
          </h2>
          {a.evaluation.unmeetable ? (
            <p className="warn">
              Ended: {a.evaluation.unmeetable.obligation} can no longer be met (
              {a.evaluation.unmeetable.reviewers.join(", ")} answered without
              approving). Re-plan to ask again.
            </p>
          ) : (
            a.evaluation.expiresAt && (
              <p>
                The gate expires <Time at={a.evaluation.expiresAt} />.
              </p>
            )
          )}
          <table>
            <thead>
              <tr>
                <th>Stage</th>
                <th>Obligation</th>
                <th>Changes</th>
                <th>Approvals</th>
                <th>Rejections</th>
              </tr>
            </thead>
            <tbody>
              {a.evaluation.stages.flatMap((stage) =>
                stage.obligations.map((o) => (
                  <tr
                    key={`${stage.name}/${o.id}`}
                    className={o.applies ? "" : "muted"}
                  >
                    <td>
                      {stage.name}
                      {stage.openedAt ? "" : " (not open)"}
                    </td>
                    <td className={o.met ? "met" : "unmet"}>
                      {o.id}{" "}
                      {o.applies
                        ? o.met
                          ? "met"
                          : // Once the gate has ended, an unmet obligation waits for nothing.
                            a.evaluation?.state === "pending"
                            ? "pending"
                            : "unmet"
                        : `dropped (${o.dropped ?? ""})`}
                      {o.applies &&
                        !o.met &&
                        abstainedReviewers(a, o.id).map((r) => (
                          <div key={r} className="muted">
                            {r} abstained and answers once per plan; only a
                            re-plan asks again
                          </div>
                        ))}
                      {o.minWaitUntil && o.minWaitUntil > now && (
                        <div>
                          waits until <Time at={o.minWaitUntil} />
                        </div>
                      )}
                    </td>
                    <td>{o.changes?.length ?? 0}</td>
                    <td>
                      {o.approvals
                        .map((x) => `${x.canonicalId} (${x.actor})`)
                        .join(", ")}
                    </td>
                    <td>{o.rejections.map((x) => x.canonicalId).join(", ")}</td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
          <Decide approval={a} viewer={props.viewer} done={decided} />
          <h3>Decisions</h3>
          <ul>
            {a.decisions.map((d) => (
              <li key={d.id}>
                <Time at={d.at} /> {d.principal.canonicalId}: {d.decision}{" "}
                {d.obligations.join(", ")}
                {d.carriedFrom && (
                  <span className="muted">
                    {" "}
                    (carried from {d.carriedFrom.planId})
                  </span>
                )}
                {d.comment && <q>{d.comment}</q>}
                {d.review && <Verdict decision={d} />}
              </li>
            ))}
          </ul>
        </section>
      )}
      {a && <Slots approval={a} />}
      <section>
        <h2>Changes</h2>
        <Changes planId={plan.id} />
      </section>
      <section>
        <h2>Effective policy (read only)</h2>
        <JsonBlock value={policy} />
      </section>
    </>
  );
}
