// Approving a different time. The first page lists the open times the
// assistant would offer for the inspection, each checked by the database,
// and the second is the passkey sign-off for the one time chosen. With
// session sign-off, which only the service operator can turn on, the first
// page posts straight to the decision.

import type { AlternativeCeremony, AlternativeTime } from "../alternative-time";
import { formatSlot } from "../format";
import { Notice, PageHead } from "../layout";
import { PasskeyScriptTag } from "../passkey-script";
import type { ApprovalDetailModel } from "../view-models";
import { PASSKEYS_LINK, SIGNOFF_NOTICES, SIGNOFF_SCRIPT_TEXT, signoffModeNotice, type SignoffView } from "./approvals";

export const ALTERNATIVE_TEXT = {
  lede:
    "Approve another open time in place of the one requested. The list holds the times the assistant would offer for this inspection: the same adjuster and length, within the firm's policy and guidance, and inside the adjuster's limit of visits that day.",
  told: "The policyholder hears the approved time the next time they call or text, as with any approval.",
  none:
    "There are no open times to offer in the next 30 days. Approve the requested time or decline the proposal.",
  notDecidable: "This proposal cannot be answered with a different time.",
  noScript: SIGNOFF_SCRIPT_TEXT.noScript,
} as const;

const backLink = (id: string) => (
  <p class="small">
    <a href={`/console/approvals/${id}`}>Return to the proposal</a>
  </p>
);

/** The open times, as a list of choices, and the button that approves the chosen one. */
export const AlternativeTimePage = (props: {
  detail: ApprovalDetailModel;
  times: readonly AlternativeTime[];
  timeZone: string;
  signoff: SignoffView;
  error?: string | undefined;
}) => {
  const { detail, signoff } = props;
  const blocked = signoff.mode === "passkey" && (signoff.problem !== null || !signoff.hasPasskey);
  const action = `/console/approvals/${detail.id}/alternative${signoff.mode === "passkey" ? "/sign" : ""}`;
  return (
    <>
      <PageHead title="Approve a different time" lede={ALTERNATIVE_TEXT.lede} />
      {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
      <section class="card" aria-labelledby="alternative-request-heading">
        <h2 id="alternative-request-heading">{detail.title}</h2>
        <dl class="facts">
          <dt>Claim</dt>
          <dd>
            <span class="mono">{detail.claimNumber}</span> {detail.policyholderName}
          </dd>
          <dt>{detail.timeLabel}</dt>
          <dd>
            {detail.current}, with {detail.currentAdjuster}
          </dd>
          <dt>Requested</dt>
          <dd>{detail.requested}</dd>
          <dt>Deadline</dt>
          <dd>{detail.expires}</dd>
        </dl>
      </section>
      <section class="card times" aria-labelledby="alternative-times-heading">
        <h2 id="alternative-times-heading">Open times</h2>
        {!detail.decision.canDecide || detail.alternativeHref === null ? (
          <p>{detail.decision.canDecide ? ALTERNATIVE_TEXT.notDecidable : detail.decision.reason}</p>
        ) : props.times.length === 0 ? (
          <p class="empty">{ALTERNATIVE_TEXT.none}</p>
        ) : blocked ? (
          <p>
            {signoff.problem !== null ? signoffModeNotice(signoff.mode, signoff.problem) : SIGNOFF_NOTICES.noPasskey}{" "}
            <a href={PASSKEYS_LINK.href}>{PASSKEYS_LINK.label}</a>
          </p>
        ) : (
          <form method="post" action={action}>
            <fieldset>
              <legend>Choose the time to approve</legend>
              {props.times.map((time, index) => (
                <label for={`time-${index}`}>
                  <input
                    id={`time-${index}`}
                    type="radio"
                    name="starts_at"
                    value={time.startsAt}
                    required
                    checked={index === 0}
                  />
                  {formatSlot(time.startsAt, time.endsAt, props.timeZone)}, with {detail.currentAdjuster}
                </label>
              ))}
            </fieldset>
            <button type="submit">{signoff.mode === "passkey" ? "Approve this time" : "Approve this time now"}</button>
          </form>
        )}
        <p class="small muted">{ALTERNATIVE_TEXT.told}</p>
        <p class="small muted">{signoffModeNotice(signoff.mode, signoff.problem)}</p>
        {backLink(detail.id)}
      </section>
    </>
  );
};

/**
 * The sign-off for one different time. The database already issued a
 * single-use challenge bound to this proposal and this exact time. The
 * passkey script signs it and posts the hidden fields, the time included,
 * to the decision route.
 */
export const AlternativeSignoffPage = (props: {
  detail: ApprovalDetailModel;
  ceremony: AlternativeCeremony;
  timeZone: string;
  expiresLabel: string;
}) => {
  const { detail, ceremony } = props;
  const approved = formatSlot(ceremony.startsAt, ceremony.endsAt, props.timeZone);
  return (
    <>
      <PageHead
        title="Approve a different time with your passkey"
        lede="Confirm that you approve this time in place of the one requested. Your passkey signs this one time on this one proposal, and the record shows which passkey signed it."
      />
      <section class="card" aria-labelledby="alternative-signoff-heading">
        <h2 id="alternative-signoff-heading">{detail.title}</h2>
        <dl class="facts">
          <dt>Claim</dt>
          <dd>
            <span class="mono">{detail.claimNumber}</span>
          </dd>
          <dt>Requested</dt>
          <dd>{detail.requested}</dd>
          <dt>Approve instead</dt>
          <dd>
            {approved}, with {detail.currentAdjuster}
          </dd>
          <dt>Deadline</dt>
          <dd>{detail.expires}</dd>
          <dt>Confirm by</dt>
          <dd>{props.expiresLabel}</dd>
        </dl>
        <form
          method="post"
          action={`/console/approvals/${detail.id}/alternative`}
          data-passkey="get"
          data-challenge={ceremony.challenge}
          data-rp-id={ceremony.rpId}
          data-timeout={String(ceremony.timeoutMs)}
          data-credentials={ceremony.credentialIds.join(" ")}
          data-unsupported={SIGNOFF_SCRIPT_TEXT.unsupported}
          data-ready={SIGNOFF_SCRIPT_TEXT.ready}
          data-waiting={SIGNOFF_SCRIPT_TEXT.waiting}
          data-sending={SIGNOFF_SCRIPT_TEXT.sending}
          data-failed={SIGNOFF_SCRIPT_TEXT.failed}
        >
          <input type="hidden" name="challenge_id" value={ceremony.challengeId} />
          <input type="hidden" name="nonce" value={ceremony.nonce} />
          <input type="hidden" name="starts_at" value={ceremony.startsAt} />
          <input type="hidden" name="ends_at" value={ceremony.endsAt} />
          <input type="hidden" name="credential_id" value="" />
          <input type="hidden" name="client_data" value="" />
          <input type="hidden" name="authenticator_data" value="" />
          <input type="hidden" name="signature" value="" />
          <input type="hidden" name="user_handle" value="" />
          <p class="signoff-status" role="status" data-passkey-status="">
            {ALTERNATIVE_TEXT.noScript}
          </p>
          <button type="button" data-passkey-start="" hidden>
            Approve this time with passkey
          </button>
        </form>
        <p class="small">
          <a href={`/console/approvals/${detail.id}/alternative`}>Choose another time without deciding</a>
        </p>
      </section>
      <PasskeyScriptTag />
    </>
  );
};
