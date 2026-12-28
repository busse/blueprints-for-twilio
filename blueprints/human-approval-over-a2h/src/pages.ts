// The supervisor's pages, as server-rendered HTML. hono/html escapes every
// value it interpolates. There's no inline script or style, so the content
// security policy can forbid both, and the one script is /passkey.js.

import { html } from "hono/html";

import { evidenceEntries, ruleText } from "./a2h";
import { PasskeyScriptTag } from "./passkey-script";
import type { DecisionCeremony, Decision, RegistrationCeremony } from "./signoff";

type Markup = ReturnType<typeof html>;

/** A time as people read it in the business's own time zone, such as "Saturday, December 19 at 10:00am". A date in another year names the year. */
export const whenText = (iso: string, timeZone: string): string => {
  const yearOf = (date: Date): string => new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(date);
  const at = new Date(iso);
  const year = yearOf(at) === yearOf(new Date()) ? {} : ({ year: "numeric" } as const);
  return new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "long", day: "numeric", ...year, hour: "numeric", minute: "2-digit" })
    .format(at)
    .replace(/\s?AM$/, "am")
    .replace(/\s?PM$/, "pm");
};

/** A visit's start and end. The day is named again only when the end falls on another one. */
export const slotText = (startIso: string, endIso: string, timeZone: string): string => {
  const [start, end] = [whenText(startIso, timeZone), whenText(endIso, timeZone)];
  const [startDay] = start.split(" at ");
  const [endDay, endTime] = end.split(" at ");
  return `${start} to ${startDay === endDay ? endTime : end}`;
};

export const STYLES = `body{font:16px/1.5 system-ui,sans-serif;margin:0 auto;max-width:44rem;padding:1rem;color:#1d1d1f;background:#fff}
h1{font-size:1.5rem}h2{font-size:1.15rem}a{color:#0b57d0}dl{display:grid;grid-template-columns:fit-content(45%) 1fr;gap:.25rem 1rem}
dt{font-weight:600}dd{margin:0;overflow-wrap:anywhere}dt,h1,h2{overflow-wrap:anywhere}.card{border:1px solid #ddd;border-radius:8px;padding:1rem;margin:1rem 0}
button{font:inherit;padding:.5rem 1rem;border-radius:6px;border:1px solid #0b57d0;background:#0b57d0;color:#fff}
button.danger{background:#b3261e;border-color:#b3261e}.refusal{border-left:4px solid #b3261e;padding-left:.75rem}
.muted{color:#555;font-size:.9rem}form.inline{display:inline}input{font:inherit;padding:.4rem;width:100%;box-sizing:border-box}
nav a{display:inline-block;padding:.65rem 1rem .65rem 0}label{display:block;margin:.5rem 0}@media (prefers-color-scheme:dark){body{background:#121212;color:#eee}.card{border-color:#444}a{color:#8ab4f8}.muted{color:#aaa}}`;

type SignedIn = { displayName: string; businessName: string; otherBusinesses: { id: string; name: string }[] };

export const messagePage = (title: string, text: string): Markup => html`<h1>${title}</h1>
  <p>${text}</p>
  <p><a href="/approvals">Go to Approvals</a></p>`;

export const layout = (title: string, body: Markup, signedIn?: SignedIn): Markup => html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body>
    ${signedIn
      ? html`<p class="muted">Signed in as ${signedIn.displayName}, ${signedIn.businessName}. </p>
          <nav aria-label="Pages"><a href="/approvals">Approvals</a><a href="/passkeys">Passkeys</a></nav>
          <form method="post" action="/logout" class="inline"><button type="submit">Sign out</button></form>
          ${signedIn.otherBusinesses.map((other) => html`<form method="post" action="/business" class="inline"><button type="submit" name="business" value="${other.id}">Switch to ${other.name}</button></form> `)}`
      : ""}
    <main>${body}</main>
    <p class="muted">All data here is synthetic.</p>
  </body>
</html>`;

export const loginPage = (error?: string): Markup => html`<h1>Sign in</h1>
  ${error ? html`<p class="refusal" role="alert">${error}</p>` : ""}
  <form method="post" action="/login">
    <label>Email <input type="email" name="email" autocomplete="username" required /></label>
    <label>Password <input type="password" name="password" autocomplete="current-password" required /></label>
    <button type="submit">Sign in</button>
  </form>`;

export type ProposalView = {
  id: string;
  customerName: string;
  service: string;
  rules: string[];
  evidence: Record<string, unknown>;
  recommendation: Decision;
  status: "pending" | "approved" | "declined" | "expired";
  requestedStartsAt: string;
  requestedEndsAt: string;
  originalStartsAt: string;
  originalEndsAt: string;
  /** What happened to the visit after the proposal was filed, or null when it's as it was. */
  visitChange: "moved" | "cancelled" | null;
  expiresAt: string;
  createdBy: string;
  filedByName: string;
  decidedByName: string | null;
  decidedAt: string | null;
  decidedCredentialLabel: string | null;
};

const outcomeText = (proposal: ProposalView, timeZone: string): string => {
  switch (proposal.status) {
    case "pending":
      if (Date.parse(proposal.expiresAt) <= Date.now()) return "Nobody decided before the deadline, so this takes its default: declined. The visit stays as booked.";
      return `Waiting for a decision until ${whenText(proposal.expiresAt, timeZone)}. If nobody decides by then, it is declined and the visit stays as booked.`;
    case "approved":
      return `Approved by ${proposal.decidedByName ?? "a supervisor"} with the passkey "${proposal.decidedCredentialLabel ?? ""}". The visit moved to ${whenText(proposal.requestedStartsAt, timeZone)}.`;
    case "declined":
      return `Declined by ${proposal.decidedByName ?? "a supervisor"} with the passkey "${proposal.decidedCredentialLabel ?? ""}". The visit stays as booked.`;
    case "expired":
      return "Nobody decided before the deadline, so it took its default: declined. The visit stays as booked.";
  }
};

export const approvalsPage = (items: ProposalView[], timeZone: string, notice: string | null): Markup => html`<h1>Approvals</h1>
  ${notice ? html`<p class="muted">${notice}</p>` : ""}
  ${items.length === 0
    ? html`<p>No proposals yet. When the assistant files one, it appears here.</p>`
    : items.map(
        (item) => html`<div class="card">
          <h2><a href="/approvals/${item.id}">${item.customerName}: move ${item.service} to ${whenText(item.requestedStartsAt, timeZone)}</a></h2>
          <p class="muted">${outcomeText(item, timeZone)}</p>
        </div>`,
      )}`;

/** Why the reader can't decide, or null when they can. */
export const decisionBlock = (proposal: ProposalView, readerId: string, signoffReady: boolean, hasPasskey: boolean): string | Markup | null => {
  if (proposal.status !== "pending" || Date.parse(proposal.expiresAt) <= Date.now()) return "This proposal is closed.";
  if (proposal.createdBy === readerId) return "You filed this proposal, so another supervisor or an admin must decide it.";
  if (proposal.visitChange === "cancelled") return "The visit was cancelled after this request was filed, so there is nothing to approve. It takes its default at the deadline: declined.";
  if (!signoffReady) return "Passkey sign-off is not set up on this server, so nothing can be decided here. The operator must set PASSKEY_VERIFIER_KEY and APP_ORIGIN.";
  if (!hasPasskey) return html`You need a passkey before you can approve or decline. <a href="/passkeys">Add a passkey</a>, then come back to this proposal.`;
  return null;
};

/** On the proposal and on the sign-off page alike, so nobody signs past something they weren't shown. */
const reasonsAndEvidence = (proposal: ProposalView): Markup => html`${proposal.rules.map((rule) => html`<p>${ruleText(rule)}.</p>`)}
    <p>${proposal.filedByName} filed this and recommends that you ${proposal.recommendation} it.</p>
    <h2>Evidence</h2>
    ${Object.keys(proposal.evidence).length === 0 ? html`<p>None was given.</p>` : ""}
    <dl>
      ${evidenceEntries(proposal.evidence).map(({ label, value }) => html`<dt>${label.replace(/_/g, " ")}</dt><dd>${value}</dd>`)}
    </dl>`;

export const proposalPage = (proposal: ProposalView, timeZone: string, blocked: string | Markup | null, error?: string): Markup => html`<h1>Move ${proposal.customerName}'s visit</h1>
  <div class="card">
    <dl>
      <dt>Service</dt><dd>${proposal.service}</dd>
      <dt>Booked for</dt><dd>${slotText(proposal.originalStartsAt, proposal.originalEndsAt, timeZone)}</dd>
      <dt>Requested</dt><dd>${slotText(proposal.requestedStartsAt, proposal.requestedEndsAt, timeZone)}</dd>
      <dt>Filed by</dt><dd>${proposal.filedByName}</dd>
      <dt>Deadline</dt><dd>${whenText(proposal.expiresAt, timeZone)}</dd>
      <dt>If nobody decides</dt><dd>Declined, and the visit stays as booked</dd>
    </dl>
  </div>
  <div class="card">
    <h2>Why it needs a person</h2>
    ${reasonsAndEvidence(proposal)}
  </div>
  <div class="card">
    <h2>Decision</h2>
    ${error ? html`<p class="refusal" role="alert">${error}</p>` : ""}
    <p>${outcomeText(proposal, timeZone)}</p>
    ${blocked
      ? html`<p>${blocked}</p>`
      : html`${proposal.visitChange === "moved"
            ? html`<p>The visit was moved after this request was filed, so it can only be declined. File a new request if the change is still wanted.</p>`
            : html`<form method="post" action="/approvals/${proposal.id}/approve/sign" class="inline"><button type="submit">Approve proposal</button></form>`}
          <form method="post" action="/approvals/${proposal.id}/decline/sign" class="inline"><button type="submit" class="danger">Decline proposal</button></form>`}
    <p class="muted"><a href="/approvals/${proposal.id}/a2h">See this proposal as A2H messages</a></p>
  </div>`;

const SCRIPT_TEXT = {
  noScript: "Signing off needs a passkey and a browser that runs this page's script. If this message stays, scripts are off or this browser does not support passkeys.",
  unsupported: "This browser does not support passkeys, so you cannot sign off here.",
  ready: "Select the button, then confirm with your passkey when your device asks.",
  waiting: "Waiting for your passkey. Follow your device's prompt.",
  sending: "Passkey confirmed. Recording it.",
  failed: "The passkey prompt was closed or failed, so nothing was recorded. Select the button to try again.",
} as const;

const scriptData = html`data-unsupported="${SCRIPT_TEXT.unsupported}" data-ready="${SCRIPT_TEXT.ready}" data-waiting="${SCRIPT_TEXT.waiting}"
  data-sending="${SCRIPT_TEXT.sending}" data-failed="${SCRIPT_TEXT.failed}"`;

export const signoffPage = (proposal: ProposalView, decision: Decision, ceremony: DecisionCeremony, timeZone: string): Markup => {
  const verb = decision === "approve" ? "Approve" : "Decline";
  return html`<h1>${verb} with your passkey</h1>
    <p>Your passkey signs this one decision on this one proposal, and the record shows which passkey signed it.</p>
    <div class="card">
      <dl>
        <dt>Customer</dt><dd>${proposal.customerName}</dd>
        <dt>Service</dt><dd>${proposal.service}</dd>
        <dt>Booked for</dt><dd>${slotText(proposal.originalStartsAt, proposal.originalEndsAt, timeZone)}</dd>
        <dt>Requested</dt><dd>${slotText(proposal.requestedStartsAt, proposal.requestedEndsAt, timeZone)}</dd>
      </dl>
      ${reasonsAndEvidence(proposal)}
      <h2>Your decision</h2>
      <p>The request waits until ${whenText(proposal.expiresAt, timeZone)}. If nobody decides by then, it is declined and the visit stays as booked.</p>
      <p><strong>${verb} this request.</strong> Confirm by ${whenText(ceremony.expiresAt, timeZone)}.</p>
      <form method="post" action="/approvals/${proposal.id}/${decision}" data-passkey="get" data-challenge="${ceremony.challenge}"
        data-rp-id="${ceremony.rpId}" data-timeout="${String(ceremony.timeoutMs)}" data-credentials="${ceremony.credentialIds.join(" ")}" ${scriptData}>
        <input type="hidden" name="challenge_id" value="${ceremony.challengeId}" />
        <input type="hidden" name="nonce" value="${ceremony.nonce}" />
        <input type="hidden" name="credential_id" value="" />
        <input type="hidden" name="client_data" value="" />
        <input type="hidden" name="authenticator_data" value="" />
        <input type="hidden" name="signature" value="" />
        <input type="hidden" name="user_handle" value="" />
        <p role="status" data-passkey-status="">${SCRIPT_TEXT.noScript}</p>
        <button type="button" data-passkey-start="" hidden class="${decision === "decline" ? "danger" : ""}">${verb} proposal with passkey</button>
      </form>
      <p><a href="/approvals/${proposal.id}">Return to the proposal without deciding</a></p>
    </div>
    ${PasskeyScriptTag()}`;
};

export type PasskeyRow = { id: string; label: string; created_at: string; last_used_at: string | null };

export const passkeysPage = (passkeys: PasskeyRow[], timeZone: string, message: string | null): Markup => html`<h1>Passkeys</h1>
  ${message ? html`<p role="status">${message}</p>` : ""}
  ${passkeys.length === 0
    ? html`<p>You have no passkey yet. You need one to approve or decline a proposal.</p>`
    : passkeys.map(
        (passkey) => html`<div class="card">
          <p><strong>${passkey.label}</strong>, added ${whenText(passkey.created_at, timeZone)}${passkey.last_used_at ? html`, last used ${whenText(passkey.last_used_at, timeZone)}` : ""}</p>
          <form method="post" action="/passkeys/${passkey.id}/remove"><button type="submit" class="danger">Remove passkey</button></form>
        </div>`,
      )}
  <form method="post" action="/passkeys/register" class="card">
    <label>Name for the new passkey <input name="label" maxlength="60" value="${passkeys.length === 0 ? "This device" : `Passkey ${passkeys.length + 1}`}" /></label>
    <button type="submit">Add a passkey</button>
    <p class="muted">Adding a passkey needs a password sign-in in the last 30 minutes.</p>
  </form>`;

export const registrationPage = (ceremony: RegistrationCeremony, label: string): Markup => html`<h1>Add a passkey</h1>
  <form method="post" action="/passkeys" data-passkey="create" data-challenge="${ceremony.challenge}" data-rp-id="${ceremony.rpId}"
    data-rp-name="Approvals" data-user-handle="${ceremony.userHandle}" data-user-name="${ceremony.userName}"
    data-user-display-name="${ceremony.userDisplayName}" data-timeout="${String(ceremony.timeoutMs)}"
    data-credentials="${ceremony.excludeCredentialIds.join(" ")}" ${scriptData}>
    <input type="hidden" name="challenge_id" value="${ceremony.challengeId}" />
    <input type="hidden" name="nonce" value="${ceremony.nonce}" />
    <input type="hidden" name="label" value="${label}" />
    <input type="hidden" name="credential_id" value="" />
    <input type="hidden" name="client_data" value="" />
    <input type="hidden" name="attestation_object" value="" />
    <p role="status" data-passkey-status="">${SCRIPT_TEXT.noScript}</p>
    <button type="button" data-passkey-start="" hidden>Create passkey</button>
  </form>
  ${PasskeyScriptTag()}`;
