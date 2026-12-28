// The Conversations page: what the app recorded about each conversation
// the assistant handled. The app does not store what was said, so this page
// shows receipts, handoffs, Twilio conversation records, and Twilio
// Conversation Intelligence results, and never a transcript.

import { formatEstimate } from "../format";
import { conversationTabs, Flash, PageHead, Pill, Notice, Tabs } from "../layout";
import type { ConversationsModel } from "../view-models";

export const NO_TRANSCRIPT_NOTICE =
  "Visitline does not store what was said in a conversation, so there are no transcripts here. This page shows what the app recorded about each conversation: its receipts, any handoff, and the results Twilio Conversation Intelligence sent.";

export const ConversationsPage = (props: { model: ConversationsModel; days: number; showMethodLink: boolean; showMisses: boolean; flash?: string | undefined }) => {
  const { model } = props;
  return (
    <>
      <PageHead
        title="Conversations"
        lede={`Conversations the assistant handled in the last ${props.days} days, newest first. Costs are estimates at list prices.`}
      />
      {props.showMisses ? <Tabs label="Conversations" tabs={conversationTabs("all")} /> : null}
      <Flash code={props.flash} />
      <Notice tone="info">{NO_TRANSCRIPT_NOTICE}</Notice>

      <section class="card" aria-labelledby="conversations-heading">
        <div class="card-head">
          <h2 id="conversations-heading">From the assistant's receipts</h2>
          {props.showMethodLink ? (
            <a class="small" href="/console/ledger/method">
              How cost estimates work
            </a>
          ) : null}
        </div>
        {model.conversations.length === 0 ? (
          <p class="empty">The assistant has not handled a conversation in this period.</p>
        ) : (
          <ul class="conversations">
            {model.conversations.map((conversation) => (
              <li id={`conversation-${conversation.key}`}>
                <div class="conversation-who">
                  <strong>{conversation.policyholderName}</strong>
                  <span class="mono small">{conversation.claimNumber}</span>
                  <span class="small muted">
                    {conversation.channel}
                    {conversation.callLength ? `, ${conversation.callLength}` : ""}. Started {conversation.started}.
                  </span>
                </div>
                <div>
                  <Pill value={conversation.outcome} />
                  <p class="small">Person needed: {conversation.personNeeded.charAt(0).toLowerCase() + conversation.personNeeded.slice(1)}.</p>
                  {conversation.outstandingHandoffs > 0 ? (
                    <p class="small muted">
                      {conversation.outstandingHandoffs === 1
                        ? "This policyholder has 1 handoff nobody has closed."
                        : `This policyholder has ${conversation.outstandingHandoffs} handoffs nobody has closed.`}{" "}
                      <a href="/console/handoffs">See handoffs</a>
                    </p>
                  ) : null}
                </div>
                <dl class="conversation-figures">
                  <div>
                    <dt>Turns</dt>
                    <dd>{conversation.turns}</dd>
                  </div>
                  <div>
                    <dt>Tools used</dt>
                    <dd>{conversation.toolCalls}</dd>
                  </div>
                  <div>
                    <dt>Estimated cost</dt>
                    <dd>
                      <span class="mono">{formatEstimate(conversation.costMicroUsd)}</span>
                      {conversation.partial ? <span class="small muted"> partial usage</span> : null}
                    </dd>
                  </div>
                </dl>
                {model.canRaiseFlag ? (
                  <details class="conversation-turns">
                    <summary>Raise a flag about this conversation</summary>
                    <form method="post" action="/console/conversations/flag">
                      <input type="hidden" name="policyholder_id" value={conversation.policyholderId} />
                      {conversation.appointmentId ? <input type="hidden" name="appointment_id" value={conversation.appointmentId} /> : null}
                      <div class="fields">
                        <div class="field">
                          <label for={`flag-severity-${conversation.key}`}>Severity</label>
                          <select id={`flag-severity-${conversation.key}`} name="severity">
                            <option value="medium">Medium</option>
                            <option value="high">High</option>
                            <option value="low">Low</option>
                          </select>
                        </div>
                        <div class="field">
                          <label for={`flag-note-${conversation.key}`}>What went wrong</label>
                          <input id={`flag-note-${conversation.key}`} name="note" type="text" maxlength={300} required />
                          <span class="hint">Staff read this. It is never sent to the assistant.</span>
                        </div>
                      </div>
                      <div class="actions">
                        <button type="submit" class="secondary small">
                          Raise flag
                        </button>
                      </div>
                    </form>
                  </details>
                ) : null}
                <details class="conversation-turns">
                  <summary>Each turn</summary>
                  <ol>
                    {conversation.turnLines.map((turn) => (
                      <li class="small">
                        <strong>{turn.at}</strong> {turn.outcome.label}. Model tokens {turn.tokens}.{" "}
                        {turn.toolCalls === 1 ? "1 tool call" : `${turn.toolCalls} tool calls`}. {turn.timing}.{" "}
                        <span class="mono">{formatEstimate(turn.cost)}</span>
                        {turn.partial ? " (partial usage)" : ""}
                      </li>
                    ))}
                  </ol>
                </details>
              </li>
            ))}
          </ul>
        )}
        <p class="small muted">
          A conversation is the receipts for one policyholder on one channel, each within 24 hours of the one before. A cost
          marked as partial usage leaves out usage the channel could not measure.
        </p>
      </section>

      <div class="grid even">
        <section class="card" aria-labelledby="records-heading">
          <h2 id="records-heading">Twilio conversations recorded</h2>
          {model.records === null ? (
            <p class="empty">Only admins can read which Twilio conversations belong to the firm.</p>
          ) : model.records.length === 0 ? (
            <p class="empty">No Twilio conversation was recorded in this period.</p>
          ) : (
            <ul>
              {model.records.map((record) => (
                <li class="small">
                  <span class="mono">{record.conversationId}</span>
                  <br />
                  {record.channel} with {record.policyholderName}. First seen {record.firstSeen}, last seen {record.lastSeen}.{" "}
                  {record.intelligenceResults === 1
                    ? "1 Conversation Intelligence result."
                    : `${record.intelligenceResults} Conversation Intelligence results.`}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section class="card" aria-labelledby="intelligence-heading">
          <h2 id="intelligence-heading">Conversation Intelligence results</h2>
          {model.intelligence === null ? (
            <p class="empty">Only admins and supervisors can read Conversation Intelligence results.</p>
          ) : model.intelligence.length === 0 ? (
            <p class="empty">No results have arrived from Conversation Intelligence yet.</p>
          ) : (
            <ul>
              {model.intelligence.map((event) => (
                <li class="small" id={`intelligence-${event.id}`}>
                  <strong>{event.operator}</strong>
                  {event.sentiment ? `, sentiment ${event.sentiment}` : ""}. Received {event.received}.
                  {event.summary ? <blockquote>{event.summary}</blockquote> : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
};
