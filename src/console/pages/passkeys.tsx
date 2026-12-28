// The Passkeys and texts page: the signed-in person's own passkeys, a form
// to add or remove one, an admin's view of the firm's passkeys, and their
// choice about approval texts. Row-level security returns a person's own
// passkeys and setting, and every passkey in the firm to an admin.
// Adding a passkey goes through passkey_registration_begin and _finish,
// which refuse anyone who may not decide proposals, and removing one
// through passkey_credential_remove, which allows the owner and an admin.

import type { OwnPasskey, RegistrationCeremony, SignoffConfigProblem, SignoffMode, TextSetting } from "../../approvals/signoff";
import { formatWhen } from "../format";
import { Flash, Notice, PageHead } from "../layout";
import { PasskeyScriptTag } from "../passkey-script";
import { signoffModeNotice } from "./approvals";

export const PASSKEYS_TEXT = {
  lede: "A passkey lets you approve or decline proposals from your phone or computer with a PIN, fingerprint, or face. Approval texts tell you when a proposal needs a decision.",
  cannotDecide: "Your role does not decide proposals, so it has no passkey sign-off or approval texts.",
  recentSignIn: "Adding a passkey needs a sign-in from the last 30 minutes. If it is refused, sign out and sign in again first.",
  noTextSender:
    "No text sender is connected to this server, so texts are prepared and recorded but not sent. The approval link in a text carries no secret: opening it needs a sign-in and then your passkey.",
  registerNoScript:
    "Adding a passkey needs a browser that runs this page's script and supports passkeys. If this message stays, scripts are turned off or this browser does not support passkeys.",
  registerUnsupported: "This browser does not support passkeys. Use a current browser on your phone or computer.",
  registerReady: "Select the button, then create the passkey when your device asks.",
  registerWaiting: "Waiting for your device. Follow its prompt to create the passkey.",
  registerSending: "Passkey created. Saving it.",
  registerFailed: "The passkey prompt was closed or failed, so nothing was saved. Select the button to try again.",
  adminRemoval:
    "As an admin you can remove a colleague's passkey, for example when a phone is lost. A removed passkey can never approve or decline again.",
} as const;

/** A plain form post that removes one passkey through passkey_credential_remove. */
const RemoveForm = (props: { passkey: OwnPasskey; owner?: string }) => (
  <form method="post" action={`/console/approvals/passkeys/${props.passkey.id}/remove`} class="inline">
    <button type="submit" class="danger small">
      Remove passkey
      <span class="visually-hidden">
        {" "}
        {props.passkey.label}
        {props.owner ? ` of ${props.owner}` : ""}
      </span>
    </button>
  </form>
);

export const PasskeysPage = (props: {
  mode: SignoffMode;
  problem: SignoffConfigProblem | null;
  canDecide: boolean;
  passkeys: readonly OwnPasskey[];
  /** Other people's passkeys in the firm, for an admin. Empty for everyone else. */
  colleaguePasskeys: readonly (OwnPasskey & { ownerName: string })[];
  textSetting: TextSetting | null;
  timeZone: string;
  flash?: string | undefined;
  error?: string | undefined;
}) => (
  <>
    <PageHead title="Passkeys and texts" lede={PASSKEYS_TEXT.lede} />
    <Flash code={props.flash} />
    {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
    <Notice tone="info">{signoffModeNotice(props.mode, props.problem)}</Notice>
    {!props.canDecide ? (
      <section class="card" aria-labelledby="passkeys-role-heading">
        <h2 id="passkeys-role-heading">Not for your role</h2>
        <p>{PASSKEYS_TEXT.cannotDecide}</p>
      </section>
    ) : (
      <div class="stack">
        <section class="card" aria-labelledby="passkeys-heading">
          <h2 id="passkeys-heading">Your passkeys</h2>
          {props.passkeys.length === 0 ? (
            <p class="empty">You have no passkeys yet. Add one to approve or decline proposals.</p>
          ) : (
            <ul>
              {props.passkeys.map((passkey) => (
                <li>
                  <strong>{passkey.label}</strong>
                  <br />
                  <span class="small muted">
                    Added {formatWhen(passkey.created_at, props.timeZone)}.{" "}
                    {passkey.last_used_at ? `Last used ${formatWhen(passkey.last_used_at, props.timeZone)}.` : "Not used yet."}
                  </span>
                  <br />
                  <RemoveForm passkey={passkey} />
                </li>
              ))}
            </ul>
          )}
          {props.problem === null ? (
            <form method="post" action="/console/approvals/passkeys/register">
              <div class="fields">
                <div class="field">
                  <label for="passkey-label">Name for this passkey</label>
                  <input id="passkey-label" name="label" type="text" maxlength={60} placeholder="My phone" />
                  <span class="hint">So you can tell your passkeys apart, for example the device it's on.</span>
                </div>
              </div>
              <button type="submit">Add a passkey</button>
              <p class="small muted">{PASSKEYS_TEXT.recentSignIn}</p>
            </form>
          ) : null}
        </section>

        {props.colleaguePasskeys.length > 0 ? (
          <section class="card" aria-labelledby="firm-passkeys-heading">
            <h2 id="firm-passkeys-heading">Passkeys in your firm</h2>
            <p class="small muted">{PASSKEYS_TEXT.adminRemoval}</p>
            <ul>
              {props.colleaguePasskeys.map((passkey) => (
                <li>
                  <strong>{passkey.ownerName}</strong>, {passkey.label}
                  <br />
                  <span class="small muted">Added {formatWhen(passkey.created_at, props.timeZone)}.</span>
                  <br />
                  <RemoveForm passkey={passkey} owner={passkey.ownerName} />
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section class="card" aria-labelledby="texts-heading">
          <h2 id="texts-heading">Approval texts</h2>
          <form method="post" action="/console/approvals/passkeys/texts">
            <div class="fields">
              <div class="field">
                <label for="texts-phone">Mobile number</label>
                <input
                  id="texts-phone"
                  name="phone"
                  type="tel"
                  autocomplete="tel"
                  placeholder="+15555550123"
                  value={props.textSetting?.phone ?? ""}
                />
                <span class="hint">International format, starting with a plus sign.</span>
              </div>
            </div>
            <div class="check">
              <input id="texts-enabled" name="enabled" type="checkbox" value="on" checked={props.textSetting?.texts_enabled === true} />
              <label for="texts-enabled">Text me when a proposal in my firm needs a decision</label>
            </div>
            <div class="actions">
              <button type="submit">Save text settings</button>
            </div>
          </form>
          <p class="small muted">{PASSKEYS_TEXT.noTextSender}</p>
        </section>
      </div>
    )}
    <p class="small">
      <a href="/console/approvals">Return to Approvals</a>
    </p>
  </>
);

/** The registration step. The passkey script creates the passkey and posts it back. */
export const RegistrationPage = (props: { ceremony: RegistrationCeremony; label: string }) => {
  const { ceremony } = props;
  return (
    <>
      <PageHead title="Add a passkey" lede="Your device creates a passkey for Visitline and keeps its private key. Visitline stores only the public key." />
      <section class="card" aria-labelledby="register-heading">
        <h2 id="register-heading">Create the passkey</h2>
        <dl class="facts">
          <dt>Name</dt>
          <dd>{props.label}</dd>
          <dt>Account</dt>
          <dd>{ceremony.userName}</dd>
          <dt>Site</dt>
          <dd>{ceremony.rpId}</dd>
        </dl>
        <form
          method="post"
          action="/console/approvals/passkeys"
          data-passkey="create"
          data-challenge={ceremony.challenge}
          data-rp-id={ceremony.rpId}
          data-rp-name={ceremony.rpName}
          data-user-handle={ceremony.userHandle}
          data-user-name={ceremony.userName}
          data-user-display-name={ceremony.userDisplayName}
          data-timeout={String(ceremony.timeoutMs)}
          data-credentials={ceremony.excludeCredentialIds.join(" ")}
          data-unsupported={PASSKEYS_TEXT.registerUnsupported}
          data-ready={PASSKEYS_TEXT.registerReady}
          data-waiting={PASSKEYS_TEXT.registerWaiting}
          data-sending={PASSKEYS_TEXT.registerSending}
          data-failed={PASSKEYS_TEXT.registerFailed}
        >
          <input type="hidden" name="challenge_id" value={ceremony.challengeId} />
          <input type="hidden" name="nonce" value={ceremony.nonce} />
          <input type="hidden" name="label" value={props.label} />
          <input type="hidden" name="credential_id" value="" />
          <input type="hidden" name="client_data" value="" />
          <input type="hidden" name="attestation_object" value="" />
          <p class="signoff-status" role="status" data-passkey-status="">
            {PASSKEYS_TEXT.registerNoScript}
          </p>
          <button type="button" data-passkey-start="" hidden>
            Create passkey
          </button>
        </form>
        <p class="small">
          <a href="/console/approvals/passkeys">Return without adding a passkey</a>
        </p>
      </section>
      <PasskeyScriptTag />
    </>
  );
};
