// The Supervision section: flags waiting for a ruling, one flag with what
// the operators reported, what the assistant did, and the ruling form, and
// the firm's guidance with its history. The app stores no transcript, so
// the flag page says so and shows the records the app keeps instead.

import { Flash, Notice, PageHead, Pill, Tabs } from "../layout";
import { MINIMUM_NOTICE_HOURS } from "../../supervision/guidance";
import {
  APPOINTMENT_KIND_OPTIONS,
  GUIDANCE_KIND_OPTIONS,
  NO_RULING,
  type FlagDetailModel,
  type FlagListItem,
  type GuidanceItem,
  type GuidanceModel,
  type RecordLine,
  type RulingFormValues,
  type SupervisionModel,
} from "./view-models";

export const NO_TRANSCRIPT_NOTICE =
  "Visitline does not store what was said, so there is no transcript here. This page shows what the operators reported and what the app recorded: receipts, changes, proposals, handoffs, and summaries. Nothing on it is a reconstruction of the conversation.";

export const SUPERVISION_LEDE =
  "Flags are raised by fixed rules in the app from Twilio Conversation Intelligence results, or by a person. A supervisor or an admin rules on each one, and a ruling of a problem can publish guidance the assistant follows from its next turn.";

const SupervisionTabs = (props: { current: "flags" | "guidance"; readsFlags: boolean }) => (
  <Tabs
    label="Supervision"
    tabs={[
      ...(props.readsFlags ? [{ href: "/console/supervision", label: "Flags", current: props.current === "flags" }] : []),
      { href: "/console/supervision/guidance", label: "Guidance", current: props.current === "guidance" },
    ]}
  />
);

const FlagTable = (props: { id: string; heading: string; items: readonly FlagListItem[]; empty: string }) => (
  <section class="card" aria-labelledby={props.id}>
    <h2 id={props.id}>{props.heading}</h2>
    {props.items.length === 0 ? (
      <p class="empty">{props.empty}</p>
    ) : (
      <div class="table-scroll">
        <table class="responsive">
          <thead>
            <tr>
              <th scope="col">What the rule found</th>
              <th scope="col">Who</th>
              <th scope="col">Severity</th>
              <th scope="col">Ruling</th>
            </tr>
          </thead>
          <tbody>
            {props.items.map((item) => (
              <tr id={`flag-${item.id}`}>
                <td>
                  <a href={item.href}>{item.rule}</a>
                  <br />
                  <span class="small muted">
                    {item.source}, {item.raised}
                  </span>
                </td>
                <td>
                  {item.policyholderName}
                  {item.claimNumber ? (
                    <>
                      <br />
                      <span class="mono">{item.claimNumber}</span>
                    </>
                  ) : null}
                </td>
                <td>
                  <Pill value={item.severity} />
                </td>
                <td>{item.ruling ? <Pill value={item.ruling} /> : <span class="small muted">Waiting for a ruling</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}
  </section>
);

export const SupervisionPage = (props: { model: SupervisionModel; flash?: string | undefined }) => (
  <>
    <PageHead
      title="Supervision"
      badge={props.model.open.length > 0 ? { label: `${props.model.open.length} waiting`, tone: "wait" } : { label: "None waiting", tone: "ok" }}
      lede={SUPERVISION_LEDE}
    />
    <Flash code={props.flash} />
    <SupervisionTabs current="flags" readsFlags />
    <FlagTable
      id="open-flags-heading"
      heading="Flags waiting for a ruling"
      items={props.model.open}
      empty="No flag is waiting for a ruling. When an operator rule fires or a person raises a flag, it appears here."
    />
    <FlagTable id="ruled-flags-heading" heading="Ruled flags" items={props.model.ruled} empty="No flag has been ruled on yet." />
  </>
);

const RecordList = (props: { lines: readonly RecordLine[]; empty: string }) =>
  props.lines.length === 0 ? (
    <p class="empty">{props.empty}</p>
  ) : (
    <ul class="bulleted">
      {props.lines.map((line) => (
        <li class="small">
          <strong>{line.at}</strong> {line.text}
          {line.tone ? (
            <>
              {" "}
              <Pill value={line.tone} />
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );

const RulingForm = (props: { flagId: string; seenRulingId: string | null; values: RulingFormValues }) => {
  const { values } = props;
  return (
    <form method="post" action={`/console/supervision/flags/${props.flagId}/rule`}>
      <input type="hidden" name="seen_ruling" value={props.seenRulingId ?? NO_RULING} />
      <fieldset>
        <legend>Ruling</legend>
        <div class="check">
          <input id="verdict-no-problem" type="radio" name="verdict" value="no_problem" checked={values.verdict === "no_problem"} />
          <label for="verdict-no-problem">No problem. The assistant did the right thing.</label>
        </div>
        <div class="check">
          <input id="verdict-problem" type="radio" name="verdict" value="problem" checked={values.verdict === "problem"} />
          <label for="verdict-problem">A problem. Optionally publish guidance below.</label>
        </div>
        <div class="fields">
          <div class="field">
            <label for="ruling-note">Note for staff (optional)</label>
            <input id="ruling-note" name="note" type="text" maxlength={300} value={values.note} />
            <span class="hint">Staff read this. It is never sent to the assistant.</span>
          </div>
        </div>
      </fieldset>
      <fieldset>
        <legend>Guidance for the assistant (optional)</legend>
        <p class="small muted">
          Guidance is a kind from a fixed list with set values, never free text. The app enforces it in code at the tools, and adds
          one sentence of its own to the assistant's instructions.
        </p>
        <div class="fields">
          <div class="field">
            <label for="guidance-kind">Guidance kind</label>
            <select id="guidance-kind" name="guidance_kind">
              <option value="" selected={values.guidanceKind === ""}>
                No guidance
              </option>
              {GUIDANCE_KIND_OPTIONS.map((option) => (
                <option value={option.value} selected={values.guidanceKind === option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div class="field">
            <label for="guidance-appointment-kind">Applies to, for the contractor kind</label>
            <select id="guidance-appointment-kind" name="appointment_kind">
              {APPOINTMENT_KIND_OPTIONS.map((option) => (
                <option value={option.value} selected={values.appointmentKind === option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div class="field">
            <label for="guidance-hours">Hours of notice, for the minimum notice kind</label>
            <input
              id="guidance-hours"
              name="hours"
              type="number"
              min={MINIMUM_NOTICE_HOURS.min}
              max={MINIMUM_NOTICE_HOURS.max}
              step={1}
              value={values.hours}
            />
          </div>
          <div class="field">
            <label for="guidance-note">Note about the guidance for staff (optional)</label>
            <input id="guidance-note" name="guidance_note" type="text" maxlength={300} value={values.guidanceNote} />
            <span class="hint">Shown to staff on the Guidance page. Never sent to the assistant.</span>
          </div>
        </div>
      </fieldset>
      <div class="actions">
        <button type="submit">Record ruling</button>
      </div>
    </form>
  );
};

export const FlagDetailPage = (props: {
  model: FlagDetailModel;
  form: RulingFormValues;
  flash?: string | undefined;
  error?: string | undefined;
}) => {
  const { model } = props;
  return (
    <>
      <PageHead title={model.title} badge={model.state} lede={model.source} />
      <p class="small">
        <a href="/console/supervision">Return to Supervision</a>
      </p>
      <Flash code={props.flash} />
      {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
      <Notice tone="info">{NO_TRANSCRIPT_NOTICE}</Notice>
      <div class="grid even">
        <section class="card" aria-labelledby="flag-facts-heading">
          <h2 id="flag-facts-heading">The flag</h2>
          <dl class="facts">
            <dt>Severity</dt>
            <dd>
              <Pill value={model.severity} />
            </dd>
            <dt>Raised</dt>
            <dd>{model.raisedAt}</dd>
            <dt>Policyholder</dt>
            <dd>
              {model.policyholderName}
              {model.claimNumber ? <span class="mono"> {model.claimNumber}</span> : null}
            </dd>
            <dt>Inspection now</dt>
            <dd>
              {model.appointment ? (
                <>
                  {model.appointment.when} <Pill value={model.appointment.status} />
                  {model.appointment.contractor ? <span class="small muted"> with {model.appointment.contractor}</span> : null}
                </>
              ) : (
                "Not known"
              )}
            </dd>
            {model.note ? (
              <>
                <dt>Note from the person who raised it</dt>
                <dd>{model.note}</dd>
              </>
            ) : null}
          </dl>
        </section>
        <section class="card" aria-labelledby="flag-operator-heading">
          <h2 id="flag-operator-heading">What the operators reported</h2>
          {model.operatorName ? (
            <>
              <p class="small muted">{model.operatorName}, as the app read it. Only fixed values are kept, never text.</p>
              <dl class="facts">
                {model.operatorFields.map((field) => (
                  <>
                    <dt>{field.label}</dt>
                    <dd>{field.value}</dd>
                  </>
                ))}
              </dl>
            </>
          ) : (
            <p class="empty">A person raised this flag, so no operator reported on it.</p>
          )}
          <h3>Summaries Conversation Intelligence sent</h3>
          <RecordList lines={model.summaries} empty="No summary arrived for this conversation." />
        </section>
      </div>
      <section class="card" aria-labelledby="flag-records-heading">
        <h2 id="flag-records-heading">What the assistant did</h2>
        <h3>Receipts</h3>
        <RecordList lines={model.receipts} empty="No receipt for this policyholder in the days before the flag." />
        <h3>Changes to the inspection</h3>
        {model.changes === null ? (
          <p class="empty">Only admins can read the audit trail's full record here. The inspection's current time is above, and Today shows a visit's latest change to every role.</p>
        ) : (
          <RecordList lines={model.changes} empty="The audit trail has no change to this inspection in the days before the flag." />
        )}
        <h3>Proposals and handoffs</h3>
        <RecordList lines={model.requests} empty="No proposal or handoff for this policyholder." />
      </section>
      <section class="card" aria-labelledby="flag-rulings-heading">
        <h2 id="flag-rulings-heading">Rulings</h2>
        {model.rulings.length === 0 ? (
          <p class="empty">Nobody has ruled on this flag yet.</p>
        ) : (
          <ol class="bulleted">
            {model.rulings.map((ruling) => (
              <li class="small">
                <Pill value={ruling.verdict} /> by {ruling.by} on {ruling.at}. {ruling.inForce ? "In force." : "Superseded by a later ruling."}
                {ruling.note ? <p>Note: {ruling.note}</p> : null}
                {ruling.guidance.map((line) => (
                  <p>{line}</p>
                ))}
              </li>
            ))}
          </ol>
        )}
        {model.canRule && model.ownFlag ? (
          <Notice tone="info">You raised this flag, so another supervisor or an admin rules on it.</Notice>
        ) : null}
        {model.canRule && !model.ownFlag ? (
          <>
            {model.rulings.length > 0 ? (
              <p class="small muted">A ruling is final. A new ruling supersedes the one in force. Guidance ends when no ruling in force asks for it.</p>
            ) : null}
            <RulingForm flagId={model.id} seenRulingId={model.seenRulingId} values={props.form} />
          </>
        ) : null}
        {model.canRule ? null : <Notice tone="info">Your role can read this flag. A supervisor or an admin rules on it.</Notice>}
      </section>
    </>
  );
};

const GuidanceRowView = (props: { item: GuidanceItem; canPublish: boolean; idPrefix: string }) => {
  const { item } = props;
  return (
    <tr id={`${props.idPrefix}-${item.id}`}>
      <td>
        {item.kind}
        <br />
        <span class="small muted">{item.description}</span>
        {item.note ? <p class="small">Staff note: {item.note}</p> : null}
        {item.shared ? <p class="small">{item.shared}</p> : null}
      </td>
      <td>{item.version}</td>
      <td>
        <Pill value={item.status} />
        {item.ended ? <p class="small muted">{item.ended}</p> : null}
      </td>
      <td>
        {item.publishedBy}, {item.publishedAt}
        {item.flagHref ? (
          <>
            <br />
            <a class="small" href={item.flagHref}>
              The flag it came from
            </a>
          </>
        ) : null}
      </td>
      <td>
        {props.canPublish && item.active ? (
          <form method="post" action={`/console/supervision/guidance/${item.id}/withdraw`} class="inline">
            <button type="submit" class="secondary small">
              Withdraw guidance
            </button>
          </form>
        ) : null}
      </td>
    </tr>
  );
};

const GuidanceTable = (props: { id: string; heading: string; items: readonly GuidanceItem[]; canPublish: boolean; empty: string }) => (
  <section class="card" aria-labelledby={props.id}>
    <h2 id={props.id}>{props.heading}</h2>
    {props.items.length === 0 ? (
      <p class="empty">{props.empty}</p>
    ) : (
      <div class="table-scroll">
        <table class="responsive">
          <thead>
            <tr>
              <th scope="col">Guidance</th>
              <th scope="col">Version</th>
              <th scope="col">Status</th>
              <th scope="col">Published</th>
              <th scope="col">
                <span class="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {props.items.map((item) => (
              <GuidanceRowView item={item} canPublish={props.canPublish} idPrefix={props.id} />
            ))}
          </tbody>
        </table>
      </div>
    )}
  </section>
);

export const GuidancePage = (props: { model: GuidanceModel; flash?: string | undefined; error?: string | undefined }) => (
  <>
    <PageHead
      title="Guidance"
      badge={props.model.active.length > 0 ? { label: `${props.model.active.length} active`, tone: "ok" } : { label: "None active", tone: "neutral" }}
      lede="What the firm's rulings tell the assistant. Each entry is a kind from a fixed list with set values, enforced in code. It applies to this firm only, from the assistant's next turn."
    />
    <Flash code={props.flash} />
    {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
    <SupervisionTabs current="guidance" readsFlags={props.model.canPublish} />
    {props.model.canPublish ? null : <Notice tone="info">Your role can read guidance. A supervisor or an admin publishes and withdraws it.</Notice>}
    <GuidanceTable
      id="active-guidance-heading"
      heading="Active guidance"
      items={props.model.active}
      canPublish={props.model.canPublish}
      empty="No guidance is active. The assistant follows the firm's settings only."
    />
    <GuidanceTable id="guidance-history-heading" heading="History" items={props.model.history} canPublish={false} empty="No guidance has been published yet." />
  </>
);
