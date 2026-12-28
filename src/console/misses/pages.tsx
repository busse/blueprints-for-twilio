// The Misses page: where the assistant didn't understand a caller or a
// texter, counted by kind and by day, with the conversations behind each
// count. It reads records the app already keeps and stores nothing. There
// are no transcripts, so it shows that a miss happened and never what was
// said.

import { MISS_KINDS } from "../../domain/misses";
import type { ReportRange } from "../../views/costs";
import { conversationTabs, Notice, PageHead, Tabs } from "../layout";
import { MISS_KIND_LABEL, type MissesModel } from "./view-models";

/** The page's purpose and its limits, in one sentence. */
export const MISSES_PURPOSE =
  "This page shows where the assistant did not understand a caller or a texter, stores nothing they said, and changes nothing by itself.";

export const MISSES_NO_TRANSCRIPT =
  "Visitline does not store what was said, so this page counts misses from receipts, their signals, and handoffs, and it cannot show the words that were missed.";

const times = (count: number): string => (count === 1 ? "once" : `${count.toLocaleString("en-US")} times`);

export const MissesPage = (props: { model: MissesModel; range: ReportRange; error?: string | undefined }) => {
  const { model } = props;
  return (
    <>
      <PageHead title="Misses" lede={MISSES_PURPOSE} />
      <Tabs label="Conversations" tabs={conversationTabs("misses")} />
      {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
      <form method="get" action="/console/conversations/misses" class="card actions" aria-label="Date range">
        <div class="field">
          <label for="misses-from">From</label>
          <input id="misses-from" name="from" type="date" value={props.range.from} required />
        </div>
        <div class="field">
          <label for="misses-to">To</label>
          <input id="misses-to" name="to" type="date" value={props.range.to} required />
        </div>
        <button type="submit" class="secondary">
          Show this range
        </button>
      </form>
      <p class="muted small">
        Misses from {model.fromLabel} to {model.toLabel}, by the firm's time zone. {MISSES_NO_TRANSCRIPT}
      </p>
      {model.truncated ? (
        <Notice tone="info">
          This range holds more records than the page reads at once, so the oldest are left out. Choose a shorter range to see
          every miss.
        </Notice>
      ) : null}

      <section class="card" aria-labelledby="kinds-heading">
        <h2 id="kinds-heading">Misses by kind</h2>
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Kind</th>
                <th scope="col">What it means</th>
                <th scope="col" class="number">
                  Misses
                </th>
                <th scope="col" class="number">
                  Conversations
                </th>
              </tr>
            </thead>
            <tbody>
              {model.totals.map((total) => (
                <tr id={`kind-${total.kind}`}>
                  <td>{total.count > 0 ? <a href={`#misses-${total.kind}`}>{total.label}</a> : total.label}</td>
                  <td class="small">{total.description}</td>
                  <td class="number mono">{total.count}</td>
                  <td class="number mono">{total.conversations}</td>
                </tr>
              ))}
              <tr>
                <td>All kinds</td>
                <td></td>
                <td class="number mono">{model.total}</td>
                <td></td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card" aria-labelledby="days-heading">
        <h2 id="days-heading">Misses by day</h2>
        {model.days.length === 0 ? (
          <p class="empty">The assistant has no misses in this range.</p>
        ) : (
          <>
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Day</th>
                    {MISS_KINDS.map((kind) => (
                      <th scope="col" class="number">
                        {MISS_KIND_LABEL[kind].short}
                      </th>
                    ))}
                    <th scope="col" class="number">
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {model.days.map((day) => (
                    <tr id={`day-${day.day}`}>
                      <th scope="row">{day.label}</th>
                      {MISS_KINDS.map((kind) => (
                        <td class="number mono">{day.counts[kind]}</td>
                      ))}
                      <td class="number mono">{day.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p class="small muted">Days with no misses are left out.</p>
          </>
        )}
      </section>

      {model.sections.map((section) => (
        <section class="card" id={`misses-${section.kind}`} aria-labelledby={`misses-${section.kind}-heading`}>
          <h2 id={`misses-${section.kind}-heading`}>{section.label}</h2>
          <p class="small muted">{section.description}</p>
          <ul class="bulleted">
            {section.entries.map((entry) => (
              <li id={`${section.kind}-${entry.id}`}>
                <strong>{entry.policyholderName}</strong>
                {entry.claimNumber ? <span class="mono small"> {entry.claimNumber}</span> : null}
                <span class="small">
                  {" "}
                  {entry.channel}, {entry.when}. Happened {times(entry.count)}.{" "}
                </span>
                {entry.conversationHref ? (
                  <a class="small" href={entry.conversationHref}>
                    Open conversation
                  </a>
                ) : entry.handoffHref ? null : (
                  <span class="small muted">The Conversations page lists the last 30 days only.</span>
                )}
                {entry.conversationHref && entry.handoffHref ? <span class="small">. </span> : null}
                {entry.handoffHref ? (
                  <a class="small" href={entry.handoffHref}>
                    Open handoff
                  </a>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
};
