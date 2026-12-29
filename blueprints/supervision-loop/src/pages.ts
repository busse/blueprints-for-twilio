// The supervisor's pages, as server-rendered HTML. hono/html escapes every
// value it interpolates, and there's no script. The pages decide what to
// show and never what's allowed, which the database does.
//
// Everything said about a flag or a ruling is worked out from the stored
// rows each time, so a page can't claim that guidance is in force when it
// isn't.

import { html } from "hono/html";

import type { StaffFlag, StaffGuidance, StaffRuling } from "./database";
import { GUIDANCE_APPOINTMENT_KINDS, GUIDANCE_KINDS, type GuidanceKind } from "./guidance";
import type { RulingForm } from "./ruling-form";
import { formatWhen } from "./slots";
import { APPOINTMENTS, problemOf, visitAfterRuling, visitNow, visitTime, visitTitle, type VisitSetting } from "./visit";

export type Markup = ReturnType<typeof html>;

/** Who is reading, and where. Times are shown in the firm's time zone. */
export type Reader = { userId: string; email: string; firm: { name: string; timeZone: string } };

// ------------------------------------------------------------ words

const GUIDANCE_LABEL: Record<GuidanceKind, string> = { contractor_availability: "Check the contractor's availability before rebooking" };
const VERDICT_LABEL = { no_problem: "No problem", problem: "A problem" } as const;

const OPERATOR_ANSWERS: Record<string, { question: string; answers: Record<string, string> }> = {
  rebooked: { question: "Did the assistant move the appointment?", answers: { true: "Yes", false: "No" } },
  availability_confirmed: { question: "Did it confirm that the other person could come?", answers: { yes: "Yes", no: "No", not_applicable: "Does not apply" } },
  third_party: { question: "Who else had to be there?", answers: { contractor: "A contractor", other: "Someone else", none: "Nobody" } },
};

/** The operators' answers in fixed words. A key or a value that isn't on the list is never shown. */
export const operatorAnswers = (result: Record<string, unknown>): { question: string; answer: string }[] =>
  Object.entries(OPERATOR_ANSWERS).flatMap(([key, { question, answers }]) => {
    const value = result[key];
    if (value === undefined) return [];
    const answer = (typeof value === "string" || typeof value === "boolean") && Object.hasOwn(answers, String(value)) ? answers[String(value)] : undefined;
    return [{ question, answer: answer ?? "An answer that is not on the list, so it is not shown" }];
  });

/** What the guidance makes the assistant do, in one or two plain sentences. */
const effectOf = (entry: StaffGuidance): string =>
  `The assistant offers and books only times that fit the contractor's hours, for every ${APPOINTMENTS[entry.guidance.parameters.appointment_kind].one} that has a contractor. The database refuses any other time, for your staff too.`;

/** What a ruling changed, worked out from the guidance as it is now. */
export const outcomeOf = (ruling: StaffRuling, earlier: StaffRuling | undefined, timeZone: string): string[] => {
  const { guidance } = ruling;
  if (guidance?.status === "active") return [effectOf(guidance), "This starts with its next reply."];
  if (guidance) {
    const when = guidance.endedAt ? ` on ${formatWhen(guidance.endedAt, timeZone)}` : "";
    return [guidance.status === "withdrawn" ? `The guidance from this ruling was withdrawn${when}. This ruling no longer changes what the assistant does.` : `Newer guidance replaced the guidance from this ruling${when}.`];
  }
  return [
    ...(earlier?.guidance?.status === "withdrawn" ? ["The guidance from the earlier ruling is withdrawn, and the assistant no longer follows it."] : []),
    "This ruling published no guidance, so it puts no new limit on the assistant.",
  ];
};

// ------------------------------------------------------------ layout

const pill = (tone: "ok" | "wait" | "attention" | "neutral", label: string): Markup => html`<span class="pill ${tone}">${label}</span>`;
const severityPill = (severity: string): Markup =>
  severity === "high" ? pill("attention", "High severity") : severity === "medium" ? pill("wait", "Medium severity") : pill("neutral", "Low severity");
const verdictPill = (ruling: StaffRuling): Markup => pill(ruling.verdict === "problem" ? "attention" : "ok", VERDICT_LABEL[ruling.verdict]);

const refusal = (text: string | undefined): Markup | string => (text ? html`<p class="note attention" role="alert">${text}</p>` : "");

export const layout = (title: string, body: Markup, reader: Reader | null): Markup => html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>${title} | ${reader ? reader.firm.name : "Supervision"}</title>
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body>
    <a class="skip" href="#main">Skip to content</a>
    ${reader
      ? html`<header>
          <p><strong>${reader.firm.name}</strong><br />Signed in as ${reader.email}</p>
          <form method="post" action="/logout"><button type="submit" class="quiet">Sign out</button></form>
        </header>`
      : ""}
    <main id="main" tabindex="-1">${body}</main>
    <footer>Every person, firm, and phone number here is made up.</footer>
  </body>
</html>`;

export const messagePage = (title: string, text: string): Markup => html`<h1>${title}</h1>
  <p>${text}</p>
  <p><a href="/flags">Go to Supervision</a></p>`;

export const loginPage = (error?: string): Markup => html`<h1>Sign in</h1>
  <p>For supervisors, who read what the assistant got wrong and decide what it does next time.</p>
  ${refusal(error)}
  <form method="post" action="/login" class="card">
    <div class="field"><label for="email">Email</label><input id="email" type="email" name="email" autocomplete="username" required /></div>
    <div class="field"><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required /></div>
    <button type="submit">Sign in</button>
  </form>`;

// ------------------------------------------------------------ the list

const guidanceItem = (entry: StaffGuidance, timeZone: string): Markup => html`<li>
  <strong>${GUIDANCE_LABEL[entry.guidance.kind]}</strong>
  <p>${effectOf(entry)}</p>
  <p class="small soft">Version ${entry.version}, published ${formatWhen(entry.publishedAt, timeZone)}.${entry.flagId ? html` <a href="/flags/${entry.flagId}">See the flag it came from</a>` : ""}</p>
  ${entry.staffNote ? html`<p class="small">Note for staff: ${entry.staffNote}</p>` : ""}
  <form method="post" action="/guidance/${entry.id}/withdraw"><button type="submit" class="quiet">Withdraw this guidance</button></form>
</li>`;

export const flagsPage = (view: { open: StaffFlag[]; ruled: StaffFlag[]; guidance: StaffGuidance[] }, reader: Reader, error?: string): Markup => {
  const { timeZone } = reader.firm;
  return html`<h1>Supervision</h1>
    ${refusal(error)}
    <section class="card" aria-labelledby="waiting-heading">
      <h2 id="waiting-heading">Flags waiting for a ruling</h2>
      ${view.open.length === 0
        ? html`<p class="soft">No flag is waiting. When a conversation breaks the rule, its flag appears here.</p>`
        : html`<ul class="items">
            ${view.open.map(
              (flag) => html`<li>
                <a href="/flags/${flag.id}">${visitTitle(flag)}</a>
                <p>${visitTime(flag, timeZone)}</p>
                <p>${problemOf(flag)}</p>
                ${severityPill(flag.severity)}
              </li>`,
            )}
          </ul>`}
    </section>
    <section class="card" aria-labelledby="guidance-heading">
      <h2 id="guidance-heading">What the assistant follows now</h2>
      ${view.guidance.length === 0
        ? html`<p class="soft">No guidance. The assistant offers any open time.</p>`
        : html`<ul class="items">${view.guidance.map((entry) => guidanceItem(entry, timeZone))}</ul>`}
    </section>
    <section class="card" aria-labelledby="ruled-heading">
      <h2 id="ruled-heading">Decided</h2>
      ${view.ruled.length === 0
        ? html`<p class="soft">None yet.</p>`
        : html`<ul class="items">
            ${view.ruled.map((flag) => {
              const ruling = flag.rulings.find((candidate) => candidate.inForce);
              return html`<li>
                <a href="/flags/${flag.id}">${visitTitle(flag)}</a>
                <p>${visitTime(flag, timeZone)}</p>
                <p>${problemOf(flag)}</p>
                ${ruling ? verdictPill(ruling) : ""}
              </li>`;
            })}
          </ul>`}
    </section>`;
};

// ------------------------------------------------------------ one flag

const capitalized = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

const option = (value: string, label: string, chosen: string): Markup => html`<option value="${value}" ${value === chosen ? "selected" : ""}>${label}</option>`;

const rulingForm = (flag: StaffFlag, values: RulingForm): Markup => html`<form method="post" action="/flags/${flag.id}/rule">
  <input type="hidden" name="seen_ruling" value="${flag.rulings.find((ruling) => ruling.inForce)?.id ?? "none"}" />
  <fieldset>
    <legend>Your ruling</legend>
    <div>
      <div class="choice">
        <input id="verdict-no-problem" type="radio" name="verdict" value="no_problem" required ${values.verdict === "no_problem" ? "checked" : ""} />
        <label for="verdict-no-problem"><strong>No problem.</strong> The assistant did the right thing.</label>
      </div>
      <div class="choice">
        <input id="verdict-problem" type="radio" name="verdict" value="problem" required ${values.verdict === "problem" ? "checked" : ""} />
        <label for="verdict-problem"><strong>A problem.</strong> You can choose guidance below, so it goes differently next time.</label>
      </div>
    </div>
  </fieldset>
  <fieldset>
    <legend>Guidance for the assistant</legend>
    <p class="small soft">Only a ruling of A problem can publish guidance. The code enforces it, and it stays in force until someone withdraws it.</p>
    <div class="field">
      <label for="guidance-kind">What should it do from now on?</label>
      <select id="guidance-kind" name="guidance_kind">
        ${option("", "Carry on as before", values.guidanceKind)} ${GUIDANCE_KINDS.map((kind) => option(kind, GUIDANCE_LABEL[kind], values.guidanceKind))}
      </select>
    </div>
    <div class="field">
      <label for="appointment-kind">For which appointments?</label>
      <select id="appointment-kind" name="appointment_kind" aria-describedby="appointment-kind-hint">
        ${GUIDANCE_APPOINTMENT_KINDS.map((kind) => option(kind, `${capitalized(APPOINTMENTS[kind].many)} with a contractor`, values.appointmentKind))}
      </select>
      <p id="appointment-kind-hint" class="small soft">A contractor with no hours on file gets no times at all.</p>
    </div>
  </fieldset>
  <div class="field">
    <label for="note">Note for supervisors (optional)</label>
    <input id="note" name="note" type="text" maxlength="300" value="${values.note}" aria-describedby="note-hint" />
    <p id="note-hint" class="small soft">The assistant never sees it.</p>
  </div>
  <button type="submit">Record ruling</button>
</form>`;

const whyFlagged = (flag: StaffFlag, timeZone: string): Markup => html`<section class="card" aria-labelledby="why-heading">
  <h2 id="why-heading">Why this was flagged</h2>
  <p>A flag is raised when the assistant moves a visit without confirming that the other person can come. It is high severity when that person is a contractor.</p>
  <dl>${operatorAnswers(flag.operatorResult).map(({ question, answer }) => html`<dt>${question}</dt><dd>${answer}</dd>`)}</dl>
  <p class="small soft">An automatic check of the conversation gave these answers, and it can be wrong. On a live account that check is Twilio Conversation Intelligence, and in the local run it is a stand-in. What was said is not stored here.</p>
  <details>
    <summary>Phone numbers and conversation</summary>
    <dl>
      ${flag.policyholder ? html`<dt>${flag.policyholder.name}</dt><dd>${flag.policyholder.phone}</dd>` : ""}
      ${flag.appointment?.contractorPhone ? html`<dt>The contractor</dt><dd>${flag.appointment.contractorPhone}</dd>` : ""}
      <dt>Flag raised</dt><dd>${formatWhen(flag.createdAt, timeZone)}</dd>
      <dt>Conversation id</dt><dd>${flag.conversationId}</dd>
    </dl>
  </details>
</section>`;

const rulingItem = (ruling: StaffRuling, reader: Reader): Markup => html`<li>
  ${verdictPill(ruling)}
  <p>By ${ruling.decidedBy === reader.userId ? "you" : "another supervisor"} on ${formatWhen(ruling.decidedAt, reader.firm.timeZone)}.${ruling.inForce ? "" : " A later ruling replaced it."}</p>
  ${ruling.note ? html`<p class="small">Note for supervisors: ${ruling.note}</p>` : ""}
</li>`;

/** After a ruling, two separate things: what the assistant does from now on, and what is still true of this visit. */
const outcome = (flag: StaffFlag, current: StaffRuling, earlier: StaffRuling | undefined, setting: VisitSetting): Markup => {
  const active = current.guidance?.status === "active" ? current.guidance : null;
  return html`<section id="outcome" class="card change" aria-labelledby="outcome-heading">
    <h2 id="outcome-heading">What changes now</h2>
    <p>Ruling: <strong>${VERDICT_LABEL[current.verdict]}</strong></p>
    <h3>The assistant, from now on</h3>
    ${outcomeOf(current, earlier, setting.timeZone).map((sentence) => html`<p>${sentence}</p>`)}
    ${active ? html`<form method="post" action="/guidance/${active.id}/withdraw"><button type="submit" class="quiet">Withdraw this guidance</button></form>` : ""}
    <h3>This visit</h3>
    ${visitAfterRuling(flag, current.verdict, setting).map((sentence) => html`<p>${sentence}</p>`)}
  </section>`;
};

export const flagPage = (flag: StaffFlag, setting: VisitSetting, reader: Reader, form: { values: RulingForm; error?: string }): Markup => {
  const [current, earlier] = flag.rulings;
  return html`<h1>${visitTitle(flag)}</h1>
    <p>${severityPill(flag.severity)} ${current ? pill("neutral", "Decided") : pill("wait", "Waiting for a ruling")}</p>
    ${refusal(form.error)}
    <section class="card" aria-labelledby="visit-heading">
      <h2 id="visit-heading">The visit</h2>
      <p>${visitNow(flag, setting).join(" ")}</p>
      <h2>What the assistant did</h2>
      <p>${problemOf(flag)}</p>
    </section>
    ${current
      ? outcome(flag, current, earlier, setting)
      : html`<section class="card" aria-labelledby="ruling-heading"><h2 id="ruling-heading">Rule on it</h2>${rulingForm(flag, form.values)}</section>`}
    ${whyFlagged(flag, setting.timeZone)}
    ${current
      ? html`<section class="card" aria-labelledby="ruling-heading">
          <h2 id="ruling-heading">Rulings</h2>
          <ol class="items">${flag.rulings.map((ruling) => rulingItem(ruling, reader))}</ol>
          <details ${form.error ? "open" : ""}>
            <summary>Change the ruling</summary>
            <p>A new ruling replaces the one in force and withdraws the guidance that one published.</p>
            ${rulingForm(flag, form.values)}
          </details>
        </section>`
      : ""}
    <p><a href="/flags">Return to Supervision</a></p>`;
};
