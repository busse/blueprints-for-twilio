// The Policies page: the firm's settings that decide what the assistant
// may do alone, in plain language, with the four person-only topics shown
// as fixed. Admins change the editable settings through firm_policy_update.

import { LOCKED_PERSON_ONLY_TOPICS } from "../../domain/policy";
import { FixedPill, Flash, Notice, PageHead, Pill } from "../layout";
import { FIELD, REMINDER_FIELD, type PolicyFormValues, type ReminderFormValues } from "../policy-form";
import { DAILY_VISITS_RANGE, type PoliciesModel } from "../view-models";

const ChoiceSelect = (props: {
  id: string;
  name: string;
  value: "approval" | "assistant";
  approvalLabel: string;
  assistantLabel: string;
}) => (
  <select id={props.id} name={props.name}>
    <option value="approval" selected={props.value === "approval"}>
      {props.approvalLabel}
    </option>
    <option value="assistant" selected={props.value === "assistant"}>
      {props.assistantLabel}
    </option>
  </select>
);

const PolicyForm = (props: { values: PolicyFormValues }) => {
  const { values } = props;
  return (
    <section class="card" aria-labelledby="edit-heading">
      <h2 id="edit-heading">Change the settings</h2>
      <p class="muted">
        Changes apply from the assistant's next turn. The database checks every value, and the audit trail records the change.
      </p>
      <form method="post" action="/console/policies">
        <fieldset>
          <legend>When the assistant needs approval</legend>
          <div class="fields">
            <div class="field">
              <label for="policy-deadline">Inspection deadline, in days after filing</label>
              <input
                id="policy-deadline"
                name={FIELD.inspectionDeadlineDays}
                type="number"
                min="1"
                max="90"
                inputmode="numeric"
                value={values.inspectionDeadlineDays}
                aria-describedby="policy-deadline-hint"
              />
              <span class="hint" id="policy-deadline-hint">
                Between 1 and 90. Applies to inspections booked after the change.
              </span>
            </div>
            <div class="field">
              <label for="policy-weekends">Weekend visits</label>
              <ChoiceSelect
                id="policy-weekends"
                name={FIELD.weekends}
                value={values.weekends}
                approvalLabel="Need a supervisor's approval"
                assistantLabel="The assistant may book them"
              />
            </div>
            <div class="field">
              <label for="policy-adjuster">Moving a visit to another adjuster</label>
              <ChoiceSelect
                id="policy-adjuster"
                name={FIELD.adjusterChange}
                value={values.adjusterChange}
                approvalLabel="Needs a supervisor's approval"
                assistantLabel="The assistant may do it"
              />
            </div>
            <div class="field">
              <label for="policy-open">Business hours open</label>
              <input id="policy-open" name={FIELD.businessHoursStart} type="time" value={values.businessHoursStart} />
            </div>
            <div class="field">
              <label for="policy-close">Business hours close</label>
              <input id="policy-close" name={FIELD.businessHoursEnd} type="time" value={values.businessHoursEnd} />
            </div>
          </div>
        </fieldset>
        <fieldset>
          <legend>Proposals and messages</legend>
          <div class="fields">
            <div class="field">
              <label for="policy-expiry">Time to decide a proposal, in minutes</label>
              <input
                id="policy-expiry"
                name={FIELD.proposalExpiryMinutes}
                type="number"
                min="5"
                max="2880"
                inputmode="numeric"
                value={values.proposalExpiryMinutes}
                aria-describedby="policy-expiry-hint"
              />
              <span class="hint" id="policy-expiry-hint">
                Between 5 and 2,880. Applies to proposals filed after the change.
              </span>
            </div>
            <div class="field">
              <label for="policy-quiet-start">Quiet hours start</label>
              <input id="policy-quiet-start" name={FIELD.quietHoursStart} type="time" value={values.quietHoursStart} />
            </div>
            <div class="field">
              <label for="policy-quiet-end">Quiet hours end</label>
              <input id="policy-quiet-end" name={FIELD.quietHoursEnd} type="time" value={values.quietHoursEnd} />
            </div>
          </div>
          <div class="check">
            <input
              id="policy-scheduling"
              name={FIELD.schedulingToPerson}
              type="checkbox"
              value="yes"
              checked={values.schedulingToPerson}
            />
            <label for="policy-scheduling">Send every scheduling request to a person</label>
          </div>
        </fieldset>
        <input type="hidden" name={FIELD.expiryOutcome} value="decline" />
        {LOCKED_PERSON_ONLY_TOPICS.map((topic) => (
          <input type="hidden" name={FIELD.personOnlyTopic} value={topic} />
        ))}
        <p class="small muted">
          Coverage, claim value, liability, and payment questions always go to a person, and a proposal nobody decides is always
          declined. These are fixed for every firm and are not part of this form.
        </p>
        <div class="actions">
          <button type="submit">Save settings</button>
        </div>
      </form>
    </section>
  );
};

const NumberField = (props: { id: string; name: string; label: string; min: number; max: number; value: string; hint: string }) => (
  <div class="field">
    <label for={props.id}>{props.label}</label>
    <input
      id={props.id}
      name={props.name}
      type="number"
      min={String(props.min)}
      max={String(props.max)}
      inputmode="numeric"
      value={props.value}
      aria-describedby={`${props.id}-hint`}
    />
    <span class="hint" id={`${props.id}-hint`}>
      {props.hint}
    </span>
  </div>
);

const ReminderForm = (props: { values: ReminderFormValues }) => {
  const { values } = props;
  return (
    <section class="card" aria-labelledby="reminder-edit-heading">
      <h2 id="reminder-edit-heading">Change the reminder settings</h2>
      <p class="muted">
        Changes apply from the next run of the reminders job. The fixed contact hours, 8:00am to 8:50pm, and the firm's quiet hours above
        still apply, and the database checks every value.
      </p>
      <form method="post" action="/console/policies/reminders">
        <div class="check">
          <input id="reminder-enabled" name={REMINDER_FIELD.enabled} type="checkbox" value="yes" checked={values.enabled} />
          <label for="reminder-enabled">Send reminders before inspections</label>
        </div>
        <fieldset>
          <legend>Channels</legend>
          <div class="check">
            <input id="reminder-voice" name={REMINDER_FIELD.channel} type="checkbox" value="voice" checked={values.voice} />
            <label for="reminder-voice">Phone calls</label>
          </div>
          <div class="check">
            <input id="reminder-sms" name={REMINDER_FIELD.channel} type="checkbox" value="sms" checked={values.sms} />
            <label for="reminder-sms">Text messages</label>
          </div>
        </fieldset>
        <div class="fields">
          <NumberField
            id="reminder-lead"
            name={REMINDER_FIELD.leadHours}
            label="Start reminding, in hours before the visit"
            min={2}
            max={168}
            value={values.leadHours}
            hint="Between 2 and 168."
          />
          <NumberField
            id="reminder-min-lead"
            name={REMINDER_FIELD.minLeadHours}
            label="Stop reminding, in hours before the visit"
            min={1}
            max={48}
            value={values.minLeadHours}
            hint="Between 1 and 48, and fewer than the start."
          />
          <NumberField
            id="reminder-attempts"
            name={REMINDER_FIELD.maxAttempts}
            label="Attempts per reminder"
            min={1}
            max={5}
            value={values.maxAttempts}
            hint="Between 1 and 5."
          />
          <NumberField
            id="reminder-retry"
            name={REMINDER_FIELD.retryMinutes}
            label="Minutes between attempts"
            min={30}
            max={1440}
            value={values.retryMinutes}
            hint="Between 30 and 1,440."
          />
        </div>
        <div class="actions">
          <button type="submit">Save reminder settings</button>
        </div>
      </form>
    </section>
  );
};

/** The form an admin uses to set the visits per adjuster per day. */
const DailyVisitsForm = (props: { value: string }) => (
  <section class="card" aria-labelledby="daily-visits-heading">
    <h2 id="daily-visits-heading">Change the visits per adjuster per day</h2>
    <p class="muted">When a supervisor approves a different time, no adjuster gets more than this many visits in a day. The database checks the range.</p>
    <form method="post" action="/console/policies/daily-visits">
      <div class="fields">
        <NumberField
          id="daily-visits"
          name="visits"
          label="Visits per adjuster per day"
          min={DAILY_VISITS_RANGE.lowest}
          max={DAILY_VISITS_RANGE.highest}
          value={props.value}
          hint={`Between ${DAILY_VISITS_RANGE.lowest} and ${DAILY_VISITS_RANGE.highest}.`}
        />
      </div>
      <div class="actions">
        <button type="submit">Save visits per day</button>
      </div>
    </form>
  </section>
);

export const PoliciesPage = (props: {
  firmName: string;
  model: PoliciesModel | null;
  form: PolicyFormValues | null;
  reminderForm: ReminderFormValues | null;
  /** The visits per adjuster per day as the form shows it. */
  dailyVisits: string | null;
  flash?: string | undefined;
  error?: string | undefined;
}) => (
  <>
    <PageHead
      title="Policies"
      lede={`What the assistant may do alone for ${props.firmName}, what needs a supervisor's approval, and what always goes to a person.`}
    />
    <Flash code={props.flash} />
    {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
    {props.model === null ? (
      <section class="card">
        <p class="empty">This firm has no settings row yet. The service operator creates it when the firm is set up.</p>
      </section>
    ) : (
      <>
        {props.model.canEdit ? null : <Notice tone="info">Your role can read these settings. An admin of your firm changes them.</Notice>}
        <div class="grid">
          <section class="card" aria-labelledby="alone-heading">
            <div class="card-head">
              <h2 id="alone-heading">What the assistant may do alone</h2>
              <span class="small muted">Last changed {props.model.updated}</span>
            </div>
            <div class="table-scroll">
              <table class="responsive">
                <thead>
                  <tr>
                    <th scope="col">Request</th>
                    <th scope="col">Setting</th>
                    <th scope="col">Handling</th>
                  </tr>
                </thead>
                <tbody>
                  {props.model.lines.map((line) => (
                    <tr>
                      <td>
                        {line.request}
                        <p class="small muted">{line.meaning}</p>
                      </td>
                      <td>{line.setting}</td>
                      <td>
                        <Pill value={line.handling} /> {line.fixed ? <FixedPill /> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <section class="card" aria-labelledby="settings-heading">
            <h2 id="settings-heading">Proposals and messages</h2>
            <dl class="facts">
              {props.model.settings.map((setting) => (
                <>
                  <dt>{setting.label}</dt>
                  <dd>
                    {setting.value} {setting.fixed ? <FixedPill /> : null}
                    <p class="small muted">{setting.meaning}</p>
                  </dd>
                </>
              ))}
            </dl>
          </section>
        </div>
        <section class="card" aria-labelledby="reminders-heading">
          <h2 id="reminders-heading">Reminders and daily visits</h2>
          <dl class="facts">
            {props.model.reminders.map((setting) => (
              <>
                <dt>{setting.label}</dt>
                <dd>
                  {setting.value}
                  <p class="small muted">{setting.meaning}</p>
                </dd>
              </>
            ))}
          </dl>
        </section>
        {props.model.canEdit && props.form ? <PolicyForm values={props.form} /> : null}
        {props.model.canEdit && props.reminderForm ? <ReminderForm values={props.reminderForm} /> : null}
        {props.model.canEditDailyVisits && props.dailyVisits !== null ? <DailyVisitsForm value={props.dailyVisits} /> : null}
      </>
    )}
  </>
);
