// The Handoffs page: conversations the assistant passed to a person, by
// status, with claim and close actions through handoff_claim and
// handoff_close. A handoff from a number that isn't a policyholder's shows
// the number, which is personal data, so it appears on staff pages only.

import type { HandoffStatus } from "../../domain/handoffs";
import { Flash, Notice, PageHead, Pill, Tabs } from "../layout";
import { HANDOFF_ACTION } from "../labels";
import type { HandoffsModel } from "../view-models";

const TAB_LABEL: Record<HandoffStatus, string> = { open: "Open", claimed: "Claimed", closed: "Closed" };

const EMPTY: Record<HandoffStatus, string> = {
  open: "No handoffs are waiting for a person. When the assistant passes a conversation on, it appears here.",
  claimed: "Nobody is following up on a handoff right now.",
  closed: "No handoff has been closed yet.",
};

export const HandoffsPage = (props: { model: HandoffsModel; flash?: string | undefined; error?: string | undefined }) => {
  const { model } = props;
  return (
    <>
      <PageHead
        title="Handoffs"
        badge={
          model.counts.open > 0 ? { label: `${model.counts.open} open`, tone: "wait" } : { label: "None open", tone: "ok" }
        }
        lede="Conversations the assistant passed to a person, including texts and calls from numbers that are not on file."
      />
      <Flash code={props.flash} />
      {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
      {model.canManage ? null : (
        <Notice tone="info">Your role can read handoffs. An admin, a supervisor, or an adjuster claims and closes them.</Notice>
      )}
      <Tabs
        label="Handoff status"
        tabs={(["open", "claimed", "closed"] as const).map((status) => ({
          href: status === "open" ? "/console/handoffs" : `/console/handoffs?status=${status}`,
          label: `${TAB_LABEL[status]} (${model.counts[status]})`,
          current: model.tab === status,
        }))}
      />
      <section class="card" aria-labelledby="handoffs-heading">
        <h2 id="handoffs-heading">{TAB_LABEL[model.tab]} handoffs</h2>
        {model.items.length === 0 ? (
          <p class="empty">{EMPTY[model.tab]}</p>
        ) : (
          <div class="table-scroll">
            <table class="responsive">
              <thead>
                <tr>
                  <th scope="col">Who</th>
                  <th scope="col">Why</th>
                  <th scope="col">Note for the person following up</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span class="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {model.items.map((item) => (
                  <tr id={`handoff-${item.id}`}>
                    <td>
                      {item.subject}
                      {item.claimNumber ? (
                        <>
                          <br />
                          <span class="mono">{item.claimNumber}</span>
                        </>
                      ) : null}
                      <br />
                      <span class="small muted">
                        {item.channel}, {item.received}
                      </span>
                    </td>
                    <td>
                      {item.reason}
                      {item.topic ? <p class="small muted">Topic: {item.topic}</p> : null}
                    </td>
                    <td>{item.summary}</td>
                    <td>
                      <Pill value={item.status} />
                      {item.claimedLine ? <p class="small muted">{item.claimedLine}</p> : null}
                      {item.closedLine ? <p class="small muted">{item.closedLine}</p> : null}
                    </td>
                    <td>
                      <div class="actions">
                        {item.actions.map((action) => (
                          <form method="post" action={`/console/handoffs/${item.id}/${action}`} class="inline">
                            <button type="submit" class={action === "claim" ? "small" : "secondary small"}>
                              {HANDOFF_ACTION[action]}
                            </button>
                          </form>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
};
