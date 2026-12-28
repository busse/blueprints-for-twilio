// The Approvals page: pending proposals soonest deadline first, the detail
// a supervisor needs to decide one, a history of decided and expired
// proposals, and the sign-off page where a supervisor confirms a decision
// with a passkey. With passkey sign-off (the default), Approve proposal and
// Decline proposal lead to the sign-off page, and the decision goes through
// proposal_decide_signed. With session sign-off, which only the service
// operator can turn on, they post straight to proposal_decide.

import { a2hJsonText, type A2hMessages } from "../../approvals/a2h-proposal";
import type { DecisionCeremony, SignoffConfigProblem, SignoffMode } from "../../approvals/signoff";
import { Flash, Notice, PageHead, Pill, Tabs } from "../layout";
import { PasskeyScriptTag } from "../passkey-script";
import type { ApprovalDetailModel, ApprovalSummary, ApprovalsModel } from "../view-models";

export type ApprovalsView = "waiting" | "history";

/** What the decision card needs to know about sign-off for this reader. */
export type SignoffView = {
  mode: SignoffMode;
  /** Why passkey sign-off is off on this server, or null when it's set up. */
  problem: SignoffConfigProblem | null;
  hasPasskey: boolean;
};

export const SIGNOFF_NOTICES = {
  passkey:
    "Passkey sign-off is on. Each approval or decline is confirmed with your passkey, and the record shows which passkey signed it.",
  session:
    "Session sign-off is on for this firm. Approving or declining here uses your signed-in session with no passkey. The service operator turned this on.",
  notConfigured:
    "Passkey sign-off is on, but it is not set up on this server, so proposals cannot be decided here. The service operator must set the passkey verifier key.",
  originMissing:
    "Passkey sign-off is on, but this server does not know its public address, so proposals cannot be decided here. The service operator must set APP_ORIGIN.",
  noPasskey: "You need a passkey before you can approve or decline. Add one on the Passkeys and texts page.",
} as const;

/** Kept for the pages that show the mode without a reader-specific state. */
export const PASSKEY_NOTICE = SIGNOFF_NOTICES.passkey;

export const PASSKEYS_LINK = { href: "/console/approvals/passkeys", label: "Passkeys and texts" } as const;

export const SIGNOFF_SCRIPT_TEXT = {
  noScript:
    "Signing off needs a passkey and a browser that runs this page's script. If this message stays, scripts are turned off or this browser does not support passkeys. Open this page in a current browser on your phone or computer.",
  unsupported:
    "This browser does not support passkeys, so you cannot sign off here. Open this page in a current browser on your phone or computer.",
  ready: "Select the button, then confirm with your passkey when your device asks.",
  waiting: "Waiting for your passkey. Follow your device's prompt.",
  sending: "Passkey confirmed. Recording the decision.",
  failed: "The passkey prompt was closed or failed, so nothing was decided. Select the button to try again.",
} as const;

/** The notice for the firm's mode and the server's configuration. Exported for the Passkeys page. */
export const signoffModeNotice = (mode: SignoffMode, problem: SignoffConfigProblem | null): string =>
  mode === "session"
    ? SIGNOFF_NOTICES.session
    : problem === "verifier_key_missing"
      ? SIGNOFF_NOTICES.notConfigured
      : problem === "app_origin_missing"
        ? SIGNOFF_NOTICES.originMissing
        : SIGNOFF_NOTICES.passkey;

const signoffNotice = (signoff: SignoffView): string => signoffModeNotice(signoff.mode, signoff.problem);

const DecisionButtons = (props: { id: string; signoff: SignoffView; alternativeHref: string | null }) => {
  const { id, signoff } = props;
  if (signoff.mode === "passkey" && signoff.problem !== null) return null;
  if (signoff.mode === "passkey" && !signoff.hasPasskey) {
    return (
      <p>
        {SIGNOFF_NOTICES.noPasskey} <a href={PASSKEYS_LINK.href}>{PASSKEYS_LINK.label}</a>
      </p>
    );
  }
  const suffix = signoff.mode === "passkey" ? "/sign" : "";
  return (
    <div class="actions">
      <form method="post" action={`/console/approvals/${id}/approve${suffix}`} class="inline">
        <button type="submit">Approve proposal</button>
      </form>
      <form method="post" action={`/console/approvals/${id}/decline${suffix}`} class="inline">
        <button type="submit" class="danger">
          Decline proposal
        </button>
      </form>
      {props.alternativeHref ? (
        <a class="button secondary" href={props.alternativeHref}>
          Approve a different time
        </a>
      ) : null}
    </div>
  );
};

const ApprovalTabs = (props: { view: ApprovalsView; model: ApprovalsModel }) => (
  <Tabs
    label="Approvals"
    tabs={[
      { href: "/console/approvals", label: `Waiting (${props.model.pending.length})`, current: props.view === "waiting" },
      { href: "/console/approvals?view=history", label: "History", current: props.view === "history" },
    ]}
  />
);

const PendingList = (props: { items: readonly ApprovalSummary[]; selectedId: string | null }) => (
  <section class="card list" aria-labelledby="waiting-heading">
    <h2 id="waiting-heading">Waiting for a decision</h2>
    {props.items.length === 0 ? (
      <p class="empty">No proposals are waiting. When the assistant or a colleague files one, it appears here.</p>
    ) : (
      <ul>
        {props.items.map((item) => (
          <li id={`proposal-${item.id}`}>
            <a class="item" href={item.href} aria-current={item.id === props.selectedId ? "page" : undefined}>
              <strong>{item.title}</strong>
              <span class="small">
                <span class="mono">{item.claimNumber}</span> {item.policyholderName}
              </span>
              <br />
              <span class="small muted">
                {item.rules}. {item.due}.
              </span>
            </a>
          </li>
        ))}
      </ul>
    )}
  </section>
);

export const ApprovalDetail = (props: { detail: ApprovalDetailModel; signoff: SignoffView; error?: string | undefined }) => {
  const { detail } = props;
  return (
    <div class="stack">
      <section class="card" aria-labelledby="detail-heading">
        <div class="card-head">
          <h2 id="detail-heading">{detail.title}</h2>
          <Pill value={detail.status} />
        </div>
        <dl class="facts">
          <dt>Claim</dt>
          <dd>
            <span class="mono">{detail.claimNumber}</span>
            {detail.lineOfBusiness ? `, ${detail.lineOfBusiness.toLowerCase()}` : ""}
          </dd>
          <dt>Policyholder</dt>
          <dd>{detail.policyholderName}</dd>
          <dt>{detail.timeLabel}</dt>
          <dd>
            {detail.current}, with {detail.currentAdjuster}
          </dd>
          <dt>Requested</dt>
          <dd>
            {detail.requested}
            {detail.requestedAdjuster && detail.requestedAdjuster !== detail.currentAdjuster
              ? `, with ${detail.requestedAdjuster}`
              : ""}
          </dd>
          {detail.approvedInstead ? (
            <>
              <dt>Approved instead</dt>
              <dd>{detail.approvedInstead}</dd>
            </>
          ) : null}
          {detail.inspectionNow ? (
            <>
              <dt>Inspection now</dt>
              <dd>{detail.inspectionNow}</dd>
            </>
          ) : null}
          <dt>Filed by</dt>
          <dd>
            {detail.filedBy}, {detail.filedAt}
          </dd>
          <dt>Deadline</dt>
          <dd>{detail.expires}</dd>
        </dl>
      </section>

      <section class="card" aria-labelledby="rules-heading">
        <h2 id="rules-heading">Why it needs a person</h2>
        {detail.ruleExplanations.map((rule) => (
          <p class="rule">
            <strong>{rule.label}.</strong> {rule.explanation}
          </p>
        ))}
        <p class="recommendation">{detail.recommendation}</p>
      </section>

      <section class="card" aria-labelledby="evidence-heading">
        <h2 id="evidence-heading">Evidence recorded with it</h2>
        {detail.evidence.length === 0 ? (
          <p class="empty">No evidence was recorded with this proposal.</p>
        ) : (
          <dl class="facts">
            {detail.evidence.map((line) => (
              <>
                <dt>{line.label}</dt>
                <dd>{line.value}</dd>
              </>
            ))}
          </dl>
        )}
        {detail.evidenceSkipped > 0 ? (
          <p class="small muted">
            {detail.evidenceSkipped === 1
              ? "1 more field holds structured data and is not shown."
              : `${detail.evidenceSkipped} more fields hold structured data and are not shown.`}
          </p>
        ) : null}
      </section>

      <section class="card" aria-labelledby="decision-heading">
        <h2 id="decision-heading">Decision</h2>
        {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
        {detail.outcome ? <p>{detail.outcome}</p> : null}
        {detail.result ? <p>{detail.result}</p> : null}
        {detail.signedWith ? <p class="small">{detail.signedWith}</p> : null}
        {detail.decision.canDecide ? (
          <>
            <DecisionButtons id={detail.id} signoff={props.signoff} alternativeHref={detail.alternativeHref} />
            <p class="small muted">{detail.ifNobodyAnswers}</p>
          </>
        ) : (
          <>
            <p>{detail.decision.reason}</p>
            {detail.waiting ? <p class="small muted">{detail.ifNobodyAnswers}</p> : null}
          </>
        )}
        <p class="small muted">{signoffNotice(props.signoff)}</p>
        {detail.a2hHref ? (
          <p class="small">
            <a href={detail.a2hHref}>View the A2H request and response</a>
          </p>
        ) : null}
      </section>
    </div>
  );
};

export const A2H_PAGE_TEXT = {
  lede: "The A2H (agent-to-human) protocol messages for this proposal, built from what the database stored when it was filed and decided.",
  request:
    "The AUTHORIZE request the decider answered on the sign-off page. Its message id was stored when the proposal was filed.",
  noRequest: "Nobody decided this proposal, so no request was answered.",
  response:
    "The RESPONSE names the request's message id and carries the passkey assertion the database stored. Anyone with the passkey's public key, shown below, can check the signature again.",
  noResponse:
    "This decision was recorded without a passkey, so there is no passkey evidence and no RESPONSE. A decision made with a passkey shows one here.",
  status: "The proposal reached its deadline with nobody deciding it, so its status is EXPIRED and the default, decline, applied.",
  alternative:
    "The supervisor approved a different time from the one requested. The RESPONSE says APPROVE, and the approved time is on the proposal's page. The A2H message does not carry it yet.",
} as const;

const JsonBlock = (props: { label: string; value: unknown }) => (
  <pre class="json" aria-label={props.label} tabindex={0}>
    <code>{a2hJsonText(props.value)}</code>
  </pre>
);

/** A settled proposal's A2H messages, as JSON, for admins and supervisors. */
export const A2hMessagesPage = (props: {
  title: string;
  proposalId: string;
  /** Whether the approval was for a different time than the one requested. */
  approvedInstead?: boolean;
  messages: A2hMessages;
  publicKey: { credential_id: string; public_key: Readonly<Record<string, unknown>>; algorithm: number } | null;
}) => {
  const { messages } = props;
  return (
    <>
      <PageHead title="A2H messages" lede={A2H_PAGE_TEXT.lede} />
      <section class="card" aria-labelledby="a2h-request-heading">
        <h2 id="a2h-request-heading">Request, {props.title}</h2>
        {messages.request ? (
          <>
            <p class="small muted">{A2H_PAGE_TEXT.request}</p>
            <JsonBlock label="AUTHORIZE request" value={messages.request} />
          </>
        ) : (
          <p>{A2H_PAGE_TEXT.noRequest}</p>
        )}
      </section>
      <section class="card" aria-labelledby="a2h-response-heading">
        <h2 id="a2h-response-heading">Response</h2>
        {messages.response ? (
          <>
            <p class="small muted">{A2H_PAGE_TEXT.response}</p>
            {props.approvedInstead ? <p class="small">{A2H_PAGE_TEXT.alternative}</p> : null}
            <JsonBlock label="RESPONSE" value={messages.response} />
            {props.publicKey ? <JsonBlock label="The passkey's public key" value={props.publicKey} /> : null}
          </>
        ) : messages.status ? (
          <>
            <p class="small muted">{A2H_PAGE_TEXT.status}</p>
            <JsonBlock label="EXPIRED status" value={messages.status} />
          </>
        ) : (
          <p>{A2H_PAGE_TEXT.noResponse}</p>
        )}
      </section>
      <p class="small">
        <a href={`/console/approvals/${props.proposalId}`}>Return to the proposal</a>
      </p>
    </>
  );
};

export const ApprovalsPage = (props: {
  model: ApprovalsModel;
  detail: ApprovalDetailModel | null;
  signoff: SignoffView;
  flash?: string | undefined;
  error?: string | undefined;
}) => (
  <>
    <PageHead
      title="Approvals"
      badge={
        props.model.pending.length > 0
          ? { label: `${props.model.pending.length} waiting`, tone: "wait" }
          : { label: "Nothing waiting", tone: "ok" }
      }
      lede="Requests outside the firm's policy, with what a supervisor needs to decide each one before its deadline."
    />
    <Flash code={props.flash} />
    <ApprovalTabs view="waiting" model={props.model} />
    <div class="grid list-detail">
      <PendingList items={props.model.pending} selectedId={props.detail?.id ?? null} />
      {props.detail ? (
        <ApprovalDetail detail={props.detail} signoff={props.signoff} error={props.error} />
      ) : (
        <section class="card" aria-labelledby="choose-heading">
          <h2 id="choose-heading">Choose a proposal</h2>
          <p>
            {props.model.pending.length === 0
              ? "There is nothing to decide right now. The history tab lists decided and expired proposals."
              : "Select a proposal in the list to see the claim, the rule it triggered, the evidence, and the recommendation."}
          </p>
          <p class="small muted">{signoffNotice(props.signoff)}</p>
          {props.model.usesPasskeys ? (
            <p class="small">
              <a href={PASSKEYS_LINK.href}>{PASSKEYS_LINK.label}</a>
            </p>
          ) : null}
        </section>
      )}
    </div>
  </>
);

/**
 * The sign-off page. The server already issued a single-use challenge for
 * this proposal and decision. The passkey script signs it and posts the
 * hidden fields to the decision route. Without the script the button stays
 * hidden and the status line says why.
 */
export const SignoffPage = (props: {
  detail: ApprovalDetailModel;
  decision: "approve" | "decline";
  ceremony: DecisionCeremony;
  expiresLabel: string;
}) => {
  const { detail, decision, ceremony } = props;
  const verb = decision === "approve" ? "Approve" : "Decline";
  return (
    <>
      <PageHead
        title={`${verb} with your passkey`}
        lede={`Confirm that you ${decision} this proposal. Your passkey signs this one decision on this one proposal, and the record shows which passkey signed it.`}
      />
      <section class="card" aria-labelledby="signoff-heading">
        <h2 id="signoff-heading">{detail.title}</h2>
        <dl class="facts">
          <dt>Claim</dt>
          <dd>
            <span class="mono">{detail.claimNumber}</span>
          </dd>
          <dt>Requested</dt>
          <dd>{detail.requested}</dd>
          <dt>Your decision</dt>
          <dd>{verb}</dd>
          <dt>Deadline</dt>
          <dd>{detail.expires}</dd>
          <dt>Confirm by</dt>
          <dd>{props.expiresLabel}</dd>
        </dl>
        <form
          method="post"
          action={`/console/approvals/${detail.id}/${decision}`}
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
          <input type="hidden" name="credential_id" value="" />
          <input type="hidden" name="client_data" value="" />
          <input type="hidden" name="authenticator_data" value="" />
          <input type="hidden" name="signature" value="" />
          <input type="hidden" name="user_handle" value="" />
          <p class="signoff-status" role="status" data-passkey-status="">
            {SIGNOFF_SCRIPT_TEXT.noScript}
          </p>
          <button type="button" data-passkey-start="" hidden class={decision === "decline" ? "danger" : undefined}>
            {`${verb} proposal with passkey`}
          </button>
        </form>
        <p class="small">
          <a href={`/console/approvals/${detail.id}`}>Return to the proposal without deciding</a>
        </p>
      </section>
      <PasskeyScriptTag />
    </>
  );
};

export const ApprovalHistoryPage = (props: { model: ApprovalsModel }) => (
  <>
    <PageHead title="Approvals" lede="Proposals that were decided, that expired, or that passed their deadline." />
    <ApprovalTabs view="history" model={props.model} />
    <section class="card" aria-labelledby="history-heading">
      <h2 id="history-heading">History</h2>
      {props.model.history.length === 0 ? (
        <p class="empty">No proposal has been decided or has expired yet.</p>
      ) : (
        <div class="table-scroll">
          <table class="responsive">
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">Claim</th>
                <th scope="col">Rules</th>
                <th scope="col">Status</th>
                <th scope="col">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {props.model.history.map((item) => (
                <tr id={`proposal-${item.id}`}>
                  <td>
                    <a href={item.href}>{item.title}</a>
                    <br />
                    <span class="small muted">Filed by {item.filedBy}</span>
                  </td>
                  <td>
                    <span class="mono">{item.claimNumber}</span>
                    <br />
                    {item.policyholderName}
                  </td>
                  <td>{item.rules}</td>
                  <td>
                    <Pill value={item.status} />
                  </td>
                  <td class="small">{item.outcome}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  </>
);
