// The Today page: the firm's inspections for today and the next working
// day by adjuster, what changed recently, and what needs a person.

import { Figures, Flash, Notice, PageHead, Pill } from "../layout";
import { APPOINTMENT_ACTION } from "../labels";
import type { AttentionItem, DayGroup, LoadModel, TodayModel } from "../view-models";

export const LOAD_NOTE =
  "Booked visits count every visit that is not cancelled. The limit is the firm's visits per adjuster per day on the Policies page. Approving a different time for a proposal keeps to it.";

export const TODAY_CHANGES_NOTE =
  "Each visit shows its latest change in the last 7 days: what changed, who or what changed it, and when. Every role at the firm sees the same changes.";

const AttentionCard = (props: { items: readonly AttentionItem[] }) => {
  const approvals = props.items.filter((item) => item.kind === "approval").length;
  const handoffs = props.items.length - approvals;
  return (
    <section class="card" aria-labelledby="attention-heading">
      <div class="card-head">
        <h2 id="attention-heading">Needs a person</h2>
        <span class="muted small">
          {approvals === 1 ? "1 approval" : `${approvals} approvals`}, {handoffs === 1 ? "1 handoff" : `${handoffs} handoffs`}
        </span>
      </div>
      {props.items.length === 0 ? (
        <p class="empty">Nothing is waiting on a person. New proposals and handoffs appear here as they arrive.</p>
      ) : (
        <div class="table-scroll">
          <table class="responsive">
            <thead>
              <tr>
                <th scope="col">Item</th>
                <th scope="col">Claim</th>
                <th scope="col">Why</th>
                <th scope="col">Due</th>
                <th scope="col">
                  <span class="visually-hidden">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {props.items.map((item) => (
                <tr>
                  <td>
                    <Pill value={item.kind === "approval" ? { label: "Approval", tone: "wait" } : { label: "Handoff", tone: "person" }} />
                  </td>
                  <td>
                    {item.claimNumber ? <span class="mono">{item.claimNumber}</span> : null}
                    {item.claimNumber ? <br /> : null}
                    {item.subject}
                  </td>
                  <td>{item.why}</td>
                  <td class="small">{item.due}</td>
                  <td>
                    <a class="button small" href={item.href}>
                      {item.kind === "approval" ? "Review proposal" : "Open handoff"}
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};

const LoadCard = (props: { load: LoadModel }) => (
  <section class="card" aria-labelledby="load-heading">
    <div class="card-head">
      <h2 id="load-heading">Adjuster load</h2>
      <span class="muted small">Limit of {props.load.limit} visits per adjuster per day</span>
    </div>
    <div class="grid even">
      {props.load.days.map((day) => (
        <div>
          <h3 id={`load-${day.key}`}>{day.heading}</h3>
          {day.adjusters.length === 0 ? (
            <p class="empty">No active adjusters are listed for this firm.</p>
          ) : (
            <ul class="load" aria-labelledby={`load-${day.key}`}>
              {day.adjusters.map((adjuster) => (
                <li>
                  <span>{adjuster.name}</span>
                  <meter
                    min="0"
                    max={String(adjuster.limit)}
                    value={String(Math.min(adjuster.booked, adjuster.limit))}
                    aria-label={`${adjuster.name}, ${adjuster.summary}`}
                  >
                    {adjuster.summary}
                  </meter>
                  <span class="load-count small">
                    {adjuster.summary} <Pill value={adjuster.state} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
    <p class="small muted">{LOAD_NOTE}</p>
  </section>
);

const DayCard = (props: { day: DayGroup }) => (
  <section class="card" aria-labelledby={`day-${props.day.key}`}>
    <div class="card-head">
      <h2 id={`day-${props.day.key}`}>{props.day.heading}</h2>
      <span class="muted small">{props.day.visits === 1 ? "1 visit" : `${props.day.visits} visits`}</span>
    </div>
    {props.day.adjusters.length === 0 ? (
      <p class="empty">No visits are booked for this day.</p>
    ) : (
      props.day.adjusters.map((adjuster) => (
        <>
          <h3>{adjuster.name}</h3>
          <ul class="visits">
            {adjuster.visits.map((visit) => (
              <li id={`appointment-${visit.id}`}>
                <span class="when">{visit.timeRange}</span>
                <div>
                  <span class="mono">{visit.claimNumber}</span> {visit.policyholderName}
                  <br />
                  <span class="small muted">
                    {visit.kind}
                    {visit.contractorName ? `, with ${visit.contractorName}` : ""}
                  </span>{" "}
                  <Pill value={visit.status} />
                  <p class="change">{visit.change ?? "No changes in the last 7 days."}</p>
                  {visit.actions.length > 0 ? (
                    <div class="visit-actions">
                      {visit.actions.map((action) => (
                        <form method="post" action={`/console/appointments/${visit.id}/${action}`} class="inline">
                          <button type="submit" class="secondary small">
                            {APPOINTMENT_ACTION[action]}
                          </button>
                        </form>
                      ))}
                    </div>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </>
      ))
    )}
  </section>
);

export const TodayPage = (props: {
  firmName: string;
  zoneLabel: string;
  model: TodayModel;
  flash?: string | undefined;
  error?: string | undefined;
}) => (
  <>
    <PageHead
      title="Today"
      lede={`${props.model.dateHeading}. Times are in ${props.zoneLabel}, the time zone ${props.firmName} works in.`}
    />
    <Flash code={props.flash} />
    {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
    <Figures label="Today's figures" figures={props.model.figures} />
    <div class="stack">
      <AttentionCard items={props.model.attention} />
      {props.model.load ? <LoadCard load={props.model.load} /> : null}
      <div class="grid even">
        {props.model.days.map((day) => (
          <DayCard day={day} />
        ))}
      </div>
      <p class="small muted">
        {TODAY_CHANGES_NOTE}
      </p>
    </div>
  </>
);
