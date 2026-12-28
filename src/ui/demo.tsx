// The public page at /demo: what the demo is, the number to call, the
// caller script with its disclaimer, the seeded sign-ins for the console by
// role, and how often the data resets.
//
// Everything on it comes from configuration and from the seed plan in
// code. It reads no database, so it can never show a caller's number. The
// only phone numbers it can show are the firm numbers the Worker is
// configured with and the fictional numbers in the seed plan.

import { buildRoutingTable } from "../channels/sms/routing";
import { demoLineSettingsFrom } from "../channels/voice/demo-line";
import type { MemberRole } from "../domain/roles";
import { buildScenario, demonstrationPersonaOf } from "../seed/scenario";
import { PageHead } from "./layout";

type Bindings = Readonly<Record<string, unknown>>;

/** The firm whose sign-ins the page lists when no firm number is configured. */
export const DEFAULT_DEMO_FIRM = "harbor-ridge";

const ROLE_ORDER: readonly Exclude<MemberRole, "agent">[] = ["admin", "supervisor", "adjuster", "viewer"];

const ROLE_NAME: Record<Exclude<MemberRole, "agent">, string> = {
  admin: "Admin",
  supervisor: "Supervisor",
  adjuster: "Adjuster",
  viewer: "Viewer",
};

export type DemoSignIn = { role: string; name: string; email: string; password: string };

export type DemoPageModel = {
  firmName: string;
  /** The firm's configured number in E.164, or null when no line is connected. */
  phoneNumber: string | null;
  personaName: string;
  claimNumber: string;
  adjusterName: string;
  demoLine: boolean;
  closed: boolean;
  maxCallMinutes: number;
  callsPerCallerPerDay: number;
  callsPerDay: number;
  resetIntervalMinutes: number;
  signIns: readonly DemoSignIn[];
  /** A supervisor at another firm, for the last step of the tour. */
  secondFirmSignIn: DemoSignIn;
};

/** Builds the page from the Worker's bindings and the seed plan. Pure. */
export const demoPageModel = (bindings: Bindings): DemoPageModel => {
  const settings = demoLineSettingsFrom(bindings);
  const plan = buildScenario();
  const connected = buildRoutingTable(bindings).routes.find(
    (route) => route.phoneNumber !== null && plan.firms.some((firm) => firm.slug === route.slug),
  );
  const firm = plan.firms.find((candidate) => candidate.slug === (connected?.slug ?? DEFAULT_DEMO_FIRM)) ?? plan.firms[0];
  if (!firm) throw new Error("the seed plan has no firm");
  const persona = demonstrationPersonaOf(firm);
  const signInsOf = (firmPlan: typeof firm): DemoSignIn[] =>
    ROLE_ORDER.flatMap((role) => {
      const user = firmPlan.users.find((candidate) => candidate.role === role && candidate.active);
      return user ? [{ role: ROLE_NAME[role], name: user.displayName, email: user.email, password: user.password }] : [];
    });
  const secondFirm = plan.firms.find((candidate) => candidate.slug !== firm.slug);
  const secondFirmSignIn = secondFirm && signInsOf(secondFirm).find((signIn) => signIn.role === ROLE_NAME.supervisor);
  if (!secondFirmSignIn) throw new Error("the seed plan has no second firm with a supervisor");
  return {
    firmName: firm.name,
    phoneNumber: connected?.phoneNumber ?? null,
    personaName: persona.policyholder.fullName,
    claimNumber: persona.claim.claimNumber,
    adjusterName: persona.adjusterName,
    demoLine: settings.enabled,
    closed: settings.closed,
    maxCallMinutes: Math.floor(settings.maxCallSeconds / 60),
    callsPerCallerPerDay: settings.callsPerCallerPerDay,
    callsPerDay: settings.callsPerDay,
    resetIntervalMinutes: settings.resetIntervalMinutes,
    signIns: signInsOf(firm),
    secondFirmSignIn,
  };
};

/** +12915550110 reads as (291) 555-0110. Any other format is shown as it is. */
export const formatPhoneNumber = (e164: string): string => {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : e164;
};

const SCRIPT: readonly { say: string; hear: string }[] = [
  { say: "Does my inspection time still work? Please confirm it.", hear: "Your inspection's day and time, and that it's confirmed" },
  { say: "Can I move it to Tuesday?", hear: "A few open times with your adjuster, starting on Tuesday" },
  { say: "The first one.", hear: "Your inspection's new day and time" },
  { say: "Can I move it to Saturday morning?", hear: "That a supervisor has been asked about Saturday, and that your current time stays booked until then" },
  { say: "No, that's all.", hear: "A short goodbye. The assistant ends the call." },
];

/** The guided tour in docs/guided-tour.md, one line a step. It needs no phone. */
const TOUR: readonly { page: string; see: string }[] = [
  { page: "Today", see: "A customer asked for a Saturday, and the request is waiting for a person." },
  { page: "Approvals", see: "Add a passkey, then approve the request with it. The visit moves." },
  { page: "Ledger", see: "What each conversation cost, and what each saved inspection cost." },
  { page: "Supervision", see: "Rule that a flagged change was a problem, and publish a rule the assistant has to follow." },
  { page: "Another firm", see: "Sign in at a second firm. It sees none of the first firm's data." },
];

const resetPhrase = (minutes: number): string =>
  minutes % 60 === 0 ? (minutes === 60 ? "every hour" : `every ${minutes / 60} hours`) : `every ${minutes} minutes`;

export const DemoPage = (props: { model: DemoPageModel }) => {
  const model = props.model;
  return (
    <div class="demo">
      <PageHead
        title="Try the Visitline demo"
        sub="Visitline is a working demo of an automated scheduling assistant for claims inspections, built on Twilio Agent Connect and Cloudflare Workers."
      />

      <section aria-labelledby="call-heading">
        <h2 id="call-heading">Call the scheduling assistant</h2>
        {model.closed ? (
          <p class="note refusal">The demo line is closed right now. A call hears a short message and ends.</p>
        ) : null}
        {model.phoneNumber ? (
          <p>
            Call <a href={`tel:${model.phoneNumber}`}>{formatPhoneNumber(model.phoneNumber)}</a>. It answers for {model.firmName}, a
            fictional adjusting firm.
          </p>
        ) : (
          <p class="muted">The phone line isn't connected in this deployment.</p>
        )}
        {model.demoLine ? <p class="muted">The demo answers calls only. Texts to the number aren't answered.</p> : null}
        {model.demoLine ? (
          <p>
            Every caller is treated as the same fictional policyholder, {model.personaName}, with claim {model.claimNumber} and an
            inspection with {model.adjusterName}. Changes you make are shared with other callers until the next reset.
          </p>
        ) : (
          <p>Call from a number that belongs to a seeded policyholder, so the assistant finds an upcoming inspection.</p>
        )}
      </section>

      <section aria-labelledby="script-heading">
        <h2 id="script-heading">The caller script</h2>
        <p class="note ok">
          This is a demonstration with fictional data. Don't share personal information on the call. The assistant handles a
          short list of scheduling requests, so follow the script. Words off the script may get a question back, or a promise
          that a person will call, and nobody will. What you say is processed by Twilio to run the call.
        </p>
        <table>
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">Say</th>
              <th scope="col">What you should hear</th>
            </tr>
          </thead>
          <tbody>
            {SCRIPT.map((step, index) => (
              <tr>
                <td>{index + 1}</td>
                <td>"{step.say}"</td>
                <td>{step.hear}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p class="muted">
          To hear a handoff, call again and ask "Does my policy cover the roof?" The assistant never answers questions about
          coverage, and says a person will call back.
        </p>
      </section>

      <section aria-labelledby="limits-heading">
        <h2 id="limits-heading">Limits on the demo line</h2>
        <ul class="plain">
          <li>A call ends after {model.maxCallMinutes} minutes.</li>
          {model.demoLine ? (
            <>
              <li>Each number can place {model.callsPerCallerPerDay} demo calls a day.</li>
              <li>The line takes {model.callsPerDay} calls a day in all. After that, it says the demo has reached its limit for today.</li>
              <li>Your number is kept only as a salted one-way digest for the daily limit, and it's deleted after a day.</li>
            </>
          ) : (
            <li>The daily call limits are off in this deployment.</li>
          )}
        </ul>
      </section>

      <section aria-labelledby="signin-heading">
        <h2 id="signin-heading">Sign in to the firm console</h2>
        <p>
          See the call from the staff side. <a href="/login">Sign in</a> with any of these seeded accounts. Each role sees and can
          do different things.
        </p>
        <table>
          <thead>
            <tr>
              <th scope="col">Role</th>
              <th scope="col">Name</th>
              <th scope="col">Email</th>
              <th scope="col">Password</th>
            </tr>
          </thead>
          <tbody>
            {model.signIns.map((signIn) => (
              <tr>
                <td>{signIn.role}</td>
                <td>{signIn.name}</td>
                <td class="mono">{signIn.email}</td>
                <td class="mono">{signIn.password}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section aria-labelledby="tour-heading">
        <h2 id="tour-heading">Take the tour without a phone</h2>
        <p>Sign in as the supervisor above, and follow these steps with the seeded data.</p>
        <table>
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">Open</th>
              <th scope="col">What to do or see</th>
            </tr>
          </thead>
          <tbody>
            {TOUR.map((step, index) => (
              <tr>
                <td>{index + 1}</td>
                <td>{step.page}</td>
                <td>{step.see}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          For step 5, sign in as <span class="mono">{model.secondFirmSignIn.email}</span> with the password{" "}
          <span class="mono">{model.secondFirmSignIn.password}</span>.
        </p>
      </section>

      <section aria-labelledby="data-heading">
        <h2 id="data-heading">Fictional data that resets</h2>
        <p>Every firm, person, claim, appointment, and phone number in this demo is fictional.</p>
        {model.demoLine ? (
          <p>
            The data goes back to its seeded state {resetPhrase(model.resetIntervalMinutes)}, so anything you change in the console
            or on a call is undone.
          </p>
        ) : (
          <p class="muted">The scheduled reset is off in this deployment.</p>
        )}
      </section>
    </div>
  );
};
