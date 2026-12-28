// The Reminders page: the reminders the scheduler made, by where they are
// (waiting, done, or skipped and why), and each policyholder's consent to
// automated calls and texts, with forms to record a consent or an opt-out
// and a button to cancel a waiting reminder. Each form posts to an audited
// function, which decides whether the reader may do it.

import { Flash, Notice, PageHead, Pill, Tabs } from "../layout";
import { CHANNEL } from "../labels";
import { CHANNELS, CONSENT_SOURCE_LABEL, CONSENT_SOURCES, type RemindersModel, type ReminderTab } from "../reminders";

const TAB_LABEL: Record<ReminderTab, string> = { waiting: "Waiting", done: "Done", skipped: "Skipped" };

const EMPTY: Record<ReminderTab, string> = {
  waiting: "No reminder is waiting. The scheduler makes one for each inspection inside the firm's reminder window.",
  done: "No reminder has reached anyone yet.",
  skipped: "No reminder was skipped or cancelled.",
};

export const RemindersPage = (props: { model: RemindersModel; flash?: string | undefined; error?: string | undefined }) => {
  const { model } = props;
  return (
    <>
      <PageHead
        title="Reminders"
        badge={model.counts.waiting > 0 ? { label: `${model.counts.waiting} waiting`, tone: "wait" } : { label: "None waiting", tone: "ok" }}
        lede="Calls and texts the assistant starts to remind a policyholder of an upcoming inspection, and who agreed to get them."
      />
      <Flash code={props.flash} />
      {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
      <Notice tone="info">
        {model.quietLine} {model.contactLine} Text reminders are built and tested automatically only. This project is not
        registered for carrier messaging, so no text reaches a real phone.
      </Notice>
      {model.canManage ? null : (
        <Notice tone="info">Your role can read reminders and consent. An admin, a supervisor, or an adjuster records consent and opt-outs.</Notice>
      )}
      <Tabs
        label="Reminder status"
        tabs={(["waiting", "done", "skipped"] as const).map((tab) => ({
          href: tab === "waiting" ? "/console/reminders" : `/console/reminders?tab=${tab}`,
          label: `${TAB_LABEL[tab]} (${model.counts[tab]})`,
          current: model.tab === tab,
        }))}
      />
      <section class="card" aria-labelledby="reminders-heading">
        <h2 id="reminders-heading">{TAB_LABEL[model.tab]} reminders</h2>
        {model.items.length === 0 ? (
          <p class="empty">{EMPTY[model.tab]}</p>
        ) : (
          <div class="table-scroll">
            <table class="responsive">
              <thead>
                <tr>
                  <th scope="col">Who</th>
                  <th scope="col">Visit</th>
                  <th scope="col">Status</th>
                  <th scope="col">Attempts</th>
                  <th scope="col">
                    <span class="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {model.items.map((item) => (
                  <tr id={`reminder-${item.id}`}>
                    <td>
                      {item.who}
                      <br />
                      <span class="small muted">{item.channel}</span>
                    </td>
                    <td>{item.visit}</td>
                    <td>
                      <Pill value={item.status} />
                      {item.reason ? <p class="small muted">{item.reason}</p> : null}
                      {item.due ? <p class="small muted">Next look: {item.due}</p> : null}
                    </td>
                    <td>
                      {item.attempts.length === 0 ? (
                        <span class="small muted">None yet</span>
                      ) : (
                        <ul class="small">
                          {item.attempts.map((attempt) => (
                            <li>{attempt}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td>
                      {item.canCancel ? (
                        <form method="post" action={`/console/reminders/${item.id}/cancel`} class="inline">
                          <button type="submit" class="secondary small">
                            Cancel reminder
                          </button>
                        </form>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section class="card" aria-labelledby="consent-heading">
        <h2 id="consent-heading">Consent to automated calls and texts</h2>
        <p class="small muted">
          No reminder goes out on a channel without consent on record. An opt-out takes effect at once and stays until a new
          consent is recorded. A policyholder who says "stop calling me" on a call, or texts STOP, is opted out by the
          assistant.
        </p>
        {model.canManage && model.consents.length > 0 ? (
          <div class="grid even">
            <form method="post" action="/console/reminders/consent">
              <fieldset>
                <legend>Record consent</legend>
                <div class="fields">
                  <div class="field">
                    <label for="consent-policyholder">Policyholder</label>
                    <select id="consent-policyholder" name="policyholder_id" required>
                      {model.consents.map((item) => (
                        <option value={item.policyholderId}>{item.name}</option>
                      ))}
                    </select>
                  </div>
                  <div class="field">
                    <label for="consent-channel">Channel</label>
                    <select id="consent-channel" name="channel" required>
                      {CHANNELS.map((channel) => (
                        <option value={channel}>{CHANNEL[channel]}</option>
                      ))}
                    </select>
                  </div>
                  <div class="field">
                    <label for="consent-source">How it was given</label>
                    <select id="consent-source" name="source" required>
                      {CONSENT_SOURCES.map((source) => (
                        <option value={source}>{CONSENT_SOURCE_LABEL[source]}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <button type="submit">Record consent</button>
              </fieldset>
            </form>
            <form method="post" action="/console/reminders/opt-out">
              <fieldset>
                <legend>Record an opt-out</legend>
                <div class="fields">
                  <div class="field">
                    <label for="opt-out-policyholder">Policyholder</label>
                    <select id="opt-out-policyholder" name="policyholder_id" required>
                      {model.consents.map((item) => (
                        <option value={item.policyholderId}>{item.name}</option>
                      ))}
                    </select>
                  </div>
                  <div class="field">
                    <label for="opt-out-channel">Channel</label>
                    <select id="opt-out-channel" name="channel" required>
                      {CHANNELS.map((channel) => (
                        <option value={channel}>{CHANNEL[channel]}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <button type="submit" class="danger">
                  Record opt-out
                </button>
              </fieldset>
            </form>
          </div>
        ) : null}
        {model.consents.length === 0 ? (
          <p class="empty">The firm has no policyholders yet.</p>
        ) : (
          <div class="table-scroll">
            <table class="responsive">
              <thead>
                <tr>
                  <th scope="col">Policyholder</th>
                  <th scope="col">Phone calls</th>
                  <th scope="col">Text messages</th>
                </tr>
              </thead>
              <tbody>
                {model.consents.map((item) => (
                  <tr id={`consent-${item.policyholderId}`}>
                    <td>{item.name}</td>
                    {CHANNELS.map((channel) => (
                      <td>
                        <span class="small muted">{CHANNEL[channel]}: </span>
                        <Pill value={item.cells[channel].label} />
                        {item.cells[channel].detail ? <p class="small muted">{item.cells[channel].detail}</p> : null}
                      </td>
                    ))}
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
