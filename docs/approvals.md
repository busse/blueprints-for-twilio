# Approvals

When a policyholder asks for a change outside the firm's policy, such as a Saturday visit, the automated scheduling assistant files a proposal. A supervisor or an admin then approves or declines it on a phone or a laptop and confirms the decision with a passkey. If nobody decides before the deadline, the proposal takes its default, which is always decline. The next time the policyholder writes or calls, the assistant tells them what happened.

This page covers the whole flow: passkeys, the decision, the approval text a supervisor gets, expiry, what the policyholder hears, how the messages map to the A2H (agent-to-human) protocol, and what isn't built. The code is in `src/approvals/`, the console pages in `src/console/`, and the database half in `supabase/migrations/20261211200001_approval_signoff.sql` and `20261211200002_approval_signoff_fixes.sql`. The second migration holds the fixes from an independent security review.

All data is synthetic.

## How a decision moves

The first screen is the sign-off a supervisor sees after selecting **Approve proposal**. Selecting the button opens the device's passkey prompt. The second is the same proposal once it's decided, marked Approved, with the inspection now at the requested time. Its decision card, further down the page, names the passkey that signed it and when that passkey was added. Both were taken with a virtual authenticator in a test browser.

![The sign-off page for a proposal to move an inspection to Saturday, January 2, 2027, with the claim, the requested time, the decision, the deadline, and the Approve proposal with passkey button.](images/console-approval-signoff.png)

![The Approvals page after the decision, with the message "Proposal approved and the change applied" and one proposal still waiting.](images/console-approval-decided.png)

1. The assistant (or a colleague) files a proposal with `proposal_create`. The database records the rules it triggered, the evidence, the recommendation, a deadline from the firm's policy, the default outcome (decline), and the inspection's time and adjuster as they were when it was filed.
2. In the same transaction, a trigger prepares one approval text for each active supervisor or admin in the firm who turned texts on, except the person who filed it.
3. Every minute on a deployed Worker, the cron runs the approvals job. Locally it runs only when you run `make run-jobs`. It sends each prepared text through the text sender port. No real sender is connected in this repo, so the texts stay prepared. See [Approval texts](#approval-texts).
4. The supervisor opens the link, signs in, and lands on the proposal in the firm console at `/console/approvals/<id>`. They select **Approve proposal** or **Decline proposal**.
5. The Worker asks the database for a challenge with `passkey_decision_begin`. The database refuses here exactly as it would refuse the decision: another firm's proposal, a role that can't decide, the person who filed it, or a proposal already settled or past its deadline. It also refuses someone with no passkey, and someone who already has 5 sign-offs started and not finished. Otherwise it stores a single-use challenge bound to the proposal, the decision, the firm, and the person, valid for 2 minutes.
6. The sign-off page hands the challenge to the browser. The person confirms with their passkey (a PIN, fingerprint, or face). The page's one script posts the signed response as an ordinary form.
7. The Worker checks the WebAuthn assertion (`src/approvals/webauthn.ts`) against the passkey's stored public key: the challenge, the origin, the relying party, user presence and verification, the reserved flag bits, the signature, and the signature counter.
8. Only if that passes, the Worker signs an attestation, an HMAC-SHA256 under a key it shares with the database, and calls `proposal_decide_signed` on the person's own session. The database checks the attestation, spends the challenge, checks the passkey belongs to the caller in that firm and hasn't been removed, refuses a counter that went backwards, and decides. The proposal records `decided_with = 'passkey'`, which passkey signed, and that passkey's name and the time it was added, and the audit row carries the passkey too.
9. If the deadline passes first, the approvals job runs `proposals_expire_due`, which marks the proposal expired with its decline default. The inspection stays as booked.

After a decision, the proposal's page shows the inspection's time when the proposal was filed, the time requested, where the inspection is now, what the decision did, and the passkey that signed it.

## Approve a different time

A supervisor or an admin can answer a request to move an inspection with another time in its place. On the proposal's page, **Approve a different time** opens `/console/approvals/<id>/alternative`, which lists up to 6 open times. The person chooses one, selects **Approve this time**, and confirms with a passkey on the next page. A request to cancel has no such option. The console code is in `src/console/alternative-time.ts`, and the database half is in `supabase/migrations/20261216120001_approve_a_different_time.sql`.

### Which times the page offers

The list comes from the same generator the assistant uses when a policyholder asks to move (`candidateSlots` in `src/agent/slots.ts`): the inspection's own adjuster and length, a business day in the firm's time zone, inside business hours, before the inspection deadline, at least 2 hours ahead, and clear of the adjuster's other visits. The page then asks the database about every candidate with `proposal_alternative_check`, and offers only the ones it would approve.

The database decides what's allowed. `alternative_time_refusal` names the first fixed limit a time breaks, and both the start of a sign-off and the decision itself refuse such a time with the code `VL014` and the limit as the hint.

| Hint | The time |
|---|---|
| `adjuster_inactive` | Belongs to an inspection whose adjuster is no longer active. Like the requested time's approval, this is refused with `P0001`, here with the hint `adjuster_inactive`. |
| `not_a_move` | Answers a request to cancel, which can't take a different time |
| `different_length` | Isn't the inspection's own length |
| `not_whole_minute` | Starts partway through a minute |
| `same_time` | Is the inspection's current time |
| `too_soon` | Starts less than 2 hours from now |
| `outside_policy` | Triggers one of the firm's policy rules with the inspection's own adjuster, the same rules `policy_check` applies |
| `guidance` | Breaks the firm's active guidance from a supervision ruling |
| `slot_taken` | Overlaps another of the adjuster's visits |
| `daily_limit` | Falls on a day where the adjuster already has the firm's visits per adjuster per day, counting every visit that isn't cancelled |

The decision checks the time again, so a visit booked onto it after the sign-off started makes the decision fail with `slot_taken`, and nothing changes.

Before it checks, the decision takes transaction-scoped advisory locks in a fixed order: the locks a supervision ruling takes when it publishes guidance, for the scopes that can apply to the inspection, then one for the adjuster and the firm-local day. Two approvals for the same adjuster and day, or an approval and a guidance ruling, can't both pass on what the other hasn't committed. The second waits and then reads the first's result.

### How the passkey covers the time

The sign-off follows the passkey flow above step for step, with the chosen time bound into every part of it.

1. `passkey_alternative_begin` refuses everything `passkey_decision_begin` refuses, and a time that breaks a fixed limit. Otherwise it stores a single-use challenge for 2 minutes, bound to the proposal, the person, the firm, and the exact start and end. The challenge has its own purpose, `decide_alternative`, so `proposal_decide_signed` can never spend it on the requested time.
2. The challenge is the SHA-256 of a purpose tag, the database's nonce, the person, the firm, the proposal, the decision, and the start and end as ISO instants (`passkey_alternative_challenge_for` in SQL, `deriveAlternativeChallenge` in TypeScript). The Worker checks that the two agree before it shows the sign-off page.
3. The sign-off page shows the requested time and the time being approved. The passkey signs the challenge, and the page posts the signed response with the time it was issued for.
4. The Worker rebuilds the challenge from the nonce and the posted time and verifies the assertion against the person's stored passkey. A time changed on the way gives a different challenge, so the signature fails there.
5. The Worker signs an attestation, `visitline.passkey.decide_alternative.v1`, over the challenge id, the challenge, the person, the firm, the proposal, the decision, the start and end, the passkey, the new counter, and the assertion's exact JSON text, under `PASSKEY_VERIFIER_KEY`.
6. `proposal_approve_alternative_signed` checks the challenge row, the challenge value, the passkey, the attestation, the assertion, and the counter, in the same order as `proposal_decide_signed`. It rebuilds the attestation from its own row, so the time comes from the database and never from the caller. Then it spends the challenge and decides through `proposal_decide_core`, the one body every decision goes through.

A stolen session can start a sign-off but can't produce the attestation. An attestation for another time fails, even under the right key, because the database rebuilds it from the row. A replay of a decision that went through meets a spent challenge (`VL005`) and a settled proposal.

With session sign-off on, the page posts the chosen time straight to `proposal_approve_alternative`. With passkeys on, which is the default, the database refuses that path with the hint `passkey_required`.

### What the record keeps

The proposal keeps `requested_starts_at` as it was filed and records the approval in `approved_starts_at`, `approved_ends_at`, and `approved_adjuster_id`, with `decided_by`, `decided_with`, the passkey that signed, and the stored assertion. A CHECK allows those columns only on an approved request to move. The `proposal.approved` audit row carries the approved time under `alternative`, and the `appointment.rescheduled` row carries the policy `approved_alternative`.

The proposal's page shows **Requested** and **Approved instead** side by side, and the history says "Approved with a different time by" the person who decided. The A2H page shows the RESPONSE with `APPROVE` and a note that the approved time is on the proposal. The A2H message doesn't carry the time yet.

## Why the database needs the attestation

Postgres can't check an ECDSA or RSA signature, so the Worker checks the passkey. That leaves a gap: anyone holding a supervisor's session token can call the database's functions directly, without the Worker. The attestation closes it. It's an HMAC over the challenge id, the challenge, the person, the firm, the proposal, the decision, the passkey, the new counter, and the verified assertion's exact JSON text, under `PASSKEY_VERIFIER_KEY`. The Worker holds that key as a secret, and the database holds the same value in `passkey_verifier`, a table no API role can select from. A stolen session can start a challenge, but it can't produce the attestation, so `proposal_decide_signed` refuses it. The database compares the attestation as SHA-256 digests of both values, so the comparison doesn't stop at the first differing character. The stack suite checks the refusals with direct calls.

We chose a shared key over giving the request path the service-role key. The app has never had the service-role key in a request, and `test/source.test.ts` keeps it that way. The verifier key can only vouch for a passkey check, and every other rule still runs under the person's own session and row-level security.

### When the keys don't match

If the Worker and the database hold different keys, every passkey decision and registration fails after the passkey itself checked out. The database refuses with the hint `attestation_mismatch`, which it uses for nothing else. The person sees that sign-off is set up wrongly on the server and that their passkey was fine, and the Worker logs one line an operator can search for, with a reason code and no secret:

```json
{"event":"passkey.signoff_problem","code":"verifier_key_mismatch","step":"decide"}
```

A database with no key at all logs `verifier_key_missing_in_database` the same way. A passkey that isn't the caller's, or was removed, is refused with the hint `assertion_invalid` and logs nothing.

`proposal_decide_signed` takes the challenge the Worker derived from the posted nonce, and compares it with the challenge row's own before it checks the attestation. A form that mixed one sign-off's challenge id with another sign-off's nonce is refused with `assertion_invalid`, so it never reads as a key mismatch and never sends the operator looking for a problem that isn't there. Before this change, such a form failed the attestation and logged a false `verifier_key_mismatch`. The human approval blueprint found it, and the stack suite now checks both cases through the console: a mixed form logs nothing, and a Worker with a different key still logs the alert.

## When the inspection changed after the request

A proposal keeps the inspection's time and adjuster from when it was filed. If either changed since, `proposal_decide_core` refuses an approval with `VL015` and changes nothing, and the page says to decline the proposal and file a new one. Declining still works. Without this, approving an old request would overwrite a newer change.

A proposal past its deadline doesn't block a new one. `proposal_create` settles it with the firm's default first, as the cron would.

## The assertion that signed each decision

`proposal_decide_signed` stores the verified WebAuthn assertion on the proposal, in `proposals.decided_assertion`, as the exact JSON the attestation covers: the credential id, the client data, the authenticator data, the signature, and the user handle. A CHECK refuses a new passkey decision without one. `proposals.decided_nonce` keeps the sign-off's nonce. Anyone with the passkey's public key and that nonce can rebuild the challenge and check the signature again later, and `test/stack/approvals.test.ts` does. A decision from before December 24, 2026 has no stored nonce, so its signature can be checked but not the decision it was for. The assertion isn't secret: it holds the passkey's credential id, which any page that asks for the passkey already shows.

Each proposal also keeps `a2h_request_message_id`, the message id of its A2H AUTHORIZE request, so the RESPONSE can name the request it answers. New proposal ids and every A2H message id are UUIDv7, from `public.uuid_v7()` in the database and `uuidV7` in `src/approvals/types.ts`, as the specification asks. Proposals from before this change keep their UUIDv4 ids. Each approval text is its own AUTHORIZE message, so it has its own stored id in `approval_texts.a2h_message_id`.

### See a decided proposal as A2H messages

On a settled proposal's page, admins and supervisors get **View the A2H request and response** (`/console/approvals/<id>/a2h`). The page shows the AUTHORIZE request and the RESPONSE, or the EXPIRED status, as JSON. `proposal_a2h_record` returns what they're built from and refuses everyone else in the firm with `42501`, and another firm's proposal reads as missing. `a2hMessagesFor` in `src/approvals/a2h-proposal.ts` builds the messages:

- The request is the one the decider answered on the sign-off page: their user id as `principal_id`, the stored message id, and the time the proposal was filed. It names no channel, since the page isn't a text.
- The RESPONSE names the stored message id and carries the stored assertion as its evidence, with the passkey's public key shown beside it.
- A decision recorded without a passkey (the seed's history, or the session-only path) has no evidence, so the page shows no RESPONSE and says why.

### Rotate the verifier key

There's one key at a time, with no grace period for the old one. A sign-off that's in progress during the change fails and has to be started again, which takes a person a few seconds.

1. Generate a new value of at least 32 characters, for example 32 random bytes in hex.
2. Store it in the database as the service role: `select public.passkey_verifier_key_set('<new value>');`.
3. Set the same value as the Worker's `PASSKEY_VERIFIER_KEY` secret, with `wrangler secret put PASSKEY_VERIFIER_KEY`, or locally in `.dev.vars`, and let the Worker restart.
4. Check the Worker's log for `verifier_key_mismatch`. Between steps 2 and 3 you'll see some, and after step 3 there should be none.

Registered passkeys don't change. The key only signs attestations, so rotating it never invalidates a passkey.

## Why Web Crypto with no library

We verify WebAuthn with the Web Crypto API that Cloudflare Workers provide, plus a small CBOR decoder, in one file of about 580 lines with comments. We considered `@simplewebauthn/server`, which is well kept and runs on Workers. We didn't use it because this app needs a narrow slice of WebAuthn: ES256 and RS256 keys, attestation "none", and user verification required. The library also brings ASN.1 and attestation-format code the app would never run, and its own dependencies to keep current. The tradeoff is that our code has to be right on its own. The security review probed it with crafted inputs and found nothing critical or high, and asked for stricter parsing, which is now in place:

- Registration requires `fmt` to be "none" with an empty `attStmt`. Before the review, the app asked browsers for attestation "none" but didn't check what came back.
- The attestation object and the authenticator data must end exactly where their last part ends, with no trailing bytes, and a CBOR map may not repeat a key.
- The public key is imported at registration, so a point that isn't on the P-256 curve, or a malformed RSA key, is refused there. An RSA key needs the exponent 65537 and a modulus of at least 2,048 bits.
- A credential id must be 16 to 1,023 bytes.
- `crossOrigin` in the client data must be absent or `false`, and the reserved flag bits must be clear.
- An ECDSA signature must be strict DER, with no extra leading zero and no empty, negative, or over-long integer.

`test/approvals/webauthn.test.ts` and `test/approvals/webauthn-hardening.test.ts` check each refusal with a software passkey that signs real ES256 and RS256 assertions, and the laptop run described under "Try it locally" used Chrome's own WebAuthn stack.

When passkey sign-off was added, `npm run bundle:check` reported 12,151.18 KiB (1,361.16 KiB gzip) before it and 12,232.63 KiB (1,379.71 KiB gzip) after, so 81.45 KiB more (18.55 KiB gzip). That covers the console pages, the script, the A2H mapping, and the jobs as well as the verifier.

## The public origin

Passkeys are bound to a site, so the Worker needs to know its own public address. It reads it from `APP_ORIGIN`, such as `https://visitline.example`, and never from the request's `Host` header. With `PASSKEY_VERIFIER_KEY` set and `APP_ORIGIN` empty, passkey sign-off is off: the Approvals page says what to set, and registration and decisions are refused with the same message.

## The one script

The console had no JavaScript, and the content security policy forbade scripts. WebAuthn can only run from a script, so the console now serves one file, `/console/passkey.js` (`src/console/passkey-script.ts`). The policy adds `script-src 'self'` and nothing else: no inline script, no `unsafe-*`, and no `connect-src`, because the script submits an ordinary form instead of calling `fetch`. `test/console/signoff.test.ts` checks the exact policy string and that the passkey script is the only script element in `src/`.

Without the script, or in a browser without passkeys, the sign-off button stays hidden and the page says why and what to do.

## Removing a passkey

A person removes their own passkey with **Remove passkey** on **Passkeys and texts**. An admin sees every passkey in the firm there and can remove a colleague's, for example when a phone is lost. Both are plain form posts to `passkey_credential_remove`, which allows only the owner and an admin of the firm. Anyone else in the firm is refused, and a passkey in another firm reads as missing. Each removal writes an audit row. The row stays, marked removed, so the decisions it signed still name it, and a removed passkey can never start or finish a sign-off again.

## Session sign-off

The older path, deciding with only the signed-in session, still exists behind a setting that is off by default. The setting is a row in `approval_settings` for the firm. With no row, the firm uses passkeys, and `proposal_decide` refuses with `42501` and the hint `passkey_required`. Only the service role writes this table, so a firm's own admin can't turn passkeys off. The Approvals page always says which mode is on.

To turn session sign-off on for one firm locally, run this as the service role, for example in the SQL editor of your local stack:

```sql
insert into public.approval_settings (firm_id, session_signoff_allowed)
select id, true from public.firms where slug = 'harbor-ridge'
on conflict (firm_id) do update set session_signoff_allowed = true;
```

The seed never touches this setting. It records its historical decisions with `proposal_decide_recorded`, a service-role-only function that runs the same checks as a live decision and marks them `decided_with = 'recorded'`, so a seed or reset that fails partway can't leave a firm on session sign-off.

## Approval texts

When a proposal is filed, the database prepares a text for each person who may decide it, turned texts on, and didn't file it. A supervisor or admin sets their number and turns texts on at **Passkeys and texts** (`/console/approvals/passkeys`). The number is personal data: only its owner can read it, and the audit trail records whether texts are on, never the number.

The text names the firm and the deadline and links to the proposal. It never names the policyholder, the claim, or the requested time, since a text can show on a locked screen. The link carries no token. Opening it needs a sign-in and then the passkey. For example:

> Visitline: a scheduling request at Harbor Ridge Adjusting needs a supervisor's decision by December 14, 11:00am. Sign in and confirm with your passkey: https://visitline.example/console/approvals/00000000-0000-4000-8000-000000000141

Before sending, the job claims each text by moving it from `prepared` to `sending` with the time, in one update only one run can win, so overlapping runs can't send it twice. Right before the sender gets the text, the job records that the send started (`send_started_at`). A text a run left in `sending` for more than 10 minutes is swept on the cron by `sends_sweep_stuck`: one whose send never started goes back to `prepared`, and one whose send may have started is closed as `failed` with the reason `send_unconfirmed`, so it's never sent twice. [docs/reminders.md](reminders.md) describes the sweep, which handles reminders the same way. Then it checks again that the proposal still waits, and that the recipient still has texts on, has the same number, and is an active member whose role decides proposals. Otherwise it marks the text skipped with a reason code: `proposal_closed`, `texts_off`, `number_changed`, `not_a_decider`, or `deadline_too_close`. A failed send stores the sender's error code, never its message.

Approval texts are built and tested automatically, against a fake sender. They aren't switched on anywhere, including the planned live demo, and no text has reached a real phone. US carriers deliver application texts only from a number registered for application-to-person messaging, so switching texts on is left to you: register your own number, then connect a sender where the Worker asks for one (`approvalTextSenderOf` in `src/approvals/jobs.ts`, which returns none in this repo). Until then, the job leaves prepared texts in place and logs how many it held. The path a person can test without texts is signing in on a phone's browser and approving with a passkey.

## Expiry

`wrangler.toml` registers one cron, `* * * * *`. The Worker's scheduled handler matches that string, sweeps the sends a run left in `sending`, and runs the approvals job: `proposals_expire_due`, then the texts. Any other cron runs the reset job, as before, and none is registered for it. The job uses the service role on the job plane and fails the cron run if it can't, so a failure shows in the platform's cron metrics.

A proposal past its deadline is refused by `proposal_decide` and `proposal_decide_signed` even before the job runs.

## What the policyholder hears

Each turn, the assistant's database port reads the newest proposal for the policyholder's inspection, and the conversation record gets one line about it. When the policyholder asks what happened to their request, the assistant answers with that sentence and makes no model call, because model text is never allowed to claim a decision. A proposal past its deadline reads as declined even before the job marks it expired.

| State | What the assistant says |
|---|---|
| Waiting | Your request to move the inspection to Saturday, December 19 at 10:00am is waiting for a supervisor, who has until Monday, December 14 at 11:00am to decide. |
| Approved | Your request to move the inspection to Saturday, December 19 at 10:00am was approved by a supervisor on Monday, December 14 at 10:30am. |
| Declined | Your request to cancel the inspection was declined by a supervisor, so the inspection stays as booked. |
| Expired | Your request to move the inspection to Saturday, December 19 at 10:00am got no decision by its deadline, Monday, December 14 at 11:00am, so it was declined and the inspection stays as booked. |

When a supervisor approved a different time, the sentence names it, for example: "Your request to move the inspection to Saturday, December 19 at 10:00am couldn't be approved as asked, so a supervisor approved a different time on Monday, December 14 at 10:30am. Your inspection is now Wednesday, December 16 at 2:00pm." It says "now" only while the inspection still starts at the approved time. If it has moved since, the sentence names the approved time and then the time the inspection is booked for as the record has it. Nobody contacts the policyholder when the decision is made, as with any approval.

An approved cancellation cancels the inspection, so the policyholder then has no upcoming inspection and hears the message for that case. It doesn't yet say that the cancellation was approved.

## How the messages map to A2H

`src/approvals/a2h-proposal.ts` turns a proposal into an A2H AUTHORIZE request to one supervisor, a passkey decision into a RESPONSE, and an expired proposal into an EXPIRED status. The approval texts job sends the request, and the console's A2H page rebuilds the request and the RESPONSE from stored data. The field names come from the A2H v1.0 spec files `a2h_framework.md` and `a2h-protocol.yaml`.

| A2H field | Our value | Source |
|---|---|---|
| `type` | `AUTHORIZE` | Spec |
| `interaction_id` | `proposals.id`, a UUIDv7 | Spec field. The spec asks for a UUIDv7 assigned by the gateway. We use the proposal's id so the interaction and the proposal are one thing. Proposals filed before ids became UUIDv7 keep their UUIDv4 ids. |
| `message_id` | `approval_texts.a2h_message_id` for a text, `proposals.a2h_request_message_id` for the sign-off page's request, each a stored UUIDv7 | Spec |
| `agent_id` | `visitline.scheduling-assistant` | Spec field, our value |
| `principal_id` | The supervisor's `auth.users` id | Spec |
| `channel.type`, `channel.address` | `sms`, `tel:` plus `approval_text_settings.phone` | Spec |
| `channel.expires_at` | `proposals.expires_at` | Spec |
| `render.body` | The text above, built from `firms.name`, `proposals.expires_at`, and the link | Spec |
| `ttl_sec` | Seconds from sending to `proposals.expires_at`, at most 86,400 | Spec. A firm's deadline can be up to 2,880 minutes, longer than the spec's maximum TTL, so the real deadline also goes in `channel.expires_at`. |
| `assurance` | `HIGH` with `passkey.webauthn.v1` | Spec |
| `explanation_bundle.why` | `proposals.rules`, in words | Spec |
| `params.extensions.proposal.policy_rule` | `proposals.rules` | Extension |
| `params.extensions.proposal.supporting_evidence` | The text values in `proposals.evidence` | Extension |
| `params.extensions.proposal.recommendation` | `proposals.recommendation` | Extension |
| `params.extensions.deadline_default` | `proposals.default_outcome`, always DECLINE | Extension |
| RESPONSE `decision` | `proposals.status` approved or declined | Spec |
| RESPONSE `decided_at` | `proposals.decided_at` | Spec |
| RESPONSE `responds_to` | `proposals.a2h_request_message_id` | Spec |
| RESPONSE `evidence.proof` | `proposals.decided_assertion`, the WebAuthn assertion the Worker verified and the attestation covered. The passkey's row is `proposals.decided_credential_id`. | Spec |
| EXPIRED status with outcome DECLINE | `proposals.status = 'expired'` | State from the spec, outcome is an extension |

### Two requirements this build doesn't meet

The A2H specification requires two things this build doesn't do.

- A JWS signature over each request and response, in the `signature` field. Nothing here signs A2H messages, so the field is left out, and the evidence record leaves out the audit bundle's `request_jws` and `response_jws`. Only the text's body is sent, to one person, so no other party reads the message and nothing checks a signature. A gateway that relays these messages would need it.
- A unique, unguessable, single-use token in each approval link (section 1.10.5). Our link carries no token, by choice. In this app the link authorizes nothing: deciding needs a signed-in session and then a passkey bound to a single-use challenge for that proposal and that decision. A token would turn the text message into a bearer credential, so anyone who saw the text, on a shared phone or a locked screen, would hold part of the authorization. Without one, a leaked link gives no access at all. The proposal can still be decided only once, which is what the single-use rule protects.

### Where the spec is silent or unclear

- Default on expiry. A2H v1.0 has no default outcome and lists "conditional defaults" as future work. Ours is an extension, and it can only be decline.
- Decline value. `DECLINE` is in the specification's enum of decisions, though its examples show only `APPROVE`. We use `DECLINE`.
- Challenge binding. The spec says the WebAuthn challenge must contain or derive from the interaction id, and shows `base64url(sha256(interaction_id + nonce))` without saying where the nonce comes from. Ours is the SHA-256 of a purpose tag, a database nonce, the person, the firm, the proposal, and the decision (`passkey_challenge_for` in SQL, `deriveChallenge` in TypeScript).
- `required_factors`. The spec doesn't say whether every listed factor is needed or any one. We list one.

## Threat model

| Threat | What stops it |
|---|---|
| A stolen session cookie used to approve | The decision needs a passkey assertion. A direct database call without the Worker's attestation is refused. |
| A stolen session cookie used to add the attacker's passkey | `passkey_registration_begin` requires a password sign-in in the last 30 minutes, read from the token's `amr` claim. |
| A viewer or adjuster adding a deciding passkey | Registration requires `proposals.decide`, checked by the database at start and finish. |
| A lost phone that holds a passkey | Its owner or an admin removes the passkey, and a removed passkey never decides again. |
| A passkey response from a look-alike site | The Worker checks the origin and the relying party id from `APP_ORIGIN`, never from the request's host, and the browser scopes passkeys to the site. |
| A recorded assertion replayed | Each challenge is single-use and lives 2 minutes. The attestation names the challenge, so an old assertion can't spend a new challenge. Two requests racing with one assertion decide once. |
| A signature for one proposal or decision used on another | The challenge is derived from the proposal and the decision, and the database binds the challenge row to both. |
| A signature for one time used to approve another | The challenge and the attestation both cover the exact start and end, the database reads the time from its own challenge row, and a different time's challenge has its own purpose, so the ordinary decision can't spend it. |
| One firm's passkey deciding another firm's proposal | Another firm's proposal reads as missing, a challenge is bound to its owner, and a passkey to its owner and firm. |
| A copied authenticator | A signature counter that doesn't move forward is refused. Synced passkeys report 0 and aren't covered. |
| The person who filed a proposal approving it | Refused at the challenge and at the decision, with or without a passkey. |
| Malformed or crafted WebAuthn data | Strict parsing refuses trailing bytes, duplicate keys, off-curve points, weak RSA keys, other attestation formats, and loose DER. |
| The approval text leaking data, or sent twice | It names the firm and the deadline only, its link has no secret, and each text is claimed before it's sent. |

## What isn't built

These are the limits of the approval flow as built. Features the demo doesn't have, such as renaming a passkey or a duty schedule, are listed once in [docs/guided-tour.md](guided-tour.md#what-isnt-built).

- A connected text sender. Approval texts are built and tested against a fake sender, and switching them on is left to you: connect a sender in `approvalTextSenderOf` (`src/approvals/jobs.ts`) and register for carrier messaging. Until then, texts are prepared and never sent.
- A grace period for the verifier key. There's one key at a time, and a rotation fails sign-offs in progress.
- Attestation statements. The app accepts attestation "none" only, so it doesn't restrict which authenticator makes a passkey.
- JWS signing of A2H messages, tokens in approval links, and an A2H gateway. See [Two requirements this build doesn't meet](#two-requirements-this-build-doesnt-meet).
- A page for whoever runs the deployment to switch a firm between passkey and session sign-off.
- A different time with another adjuster. The page offers the inspection's own adjuster only.
- The approved time in the A2H RESPONSE. It's on the proposal and in the audit trail.

## Try it locally

On a laptop:

1. Migrate and seed the working database with `make migrate` and `make seed`. The seed writes a local `PASSKEY_VERIFIER_KEY` to `.dev.vars` the first time and stores the same value in the database.
2. Start the Worker with `make dev`. The dev script sets `APP_ORIGIN` to `http://localhost:8787` when nothing else sets it, so open the app at that address and not through a tunnel. A deployed Worker gets no such default: without `APP_ORIGIN`, the Approvals page says passkey sign-off isn't set up.
3. Open `http://localhost:8787/console`, sign in as `milo@harbor-ridge.example` with `seed-harbor-ridge-milo`, and go to **Approvals**, then **Passkeys and texts**.
4. Select **Add a passkey** and follow your browser's prompt. Chrome, Safari, and Edge can keep the passkey on the laptop or on your phone.
5. Open a waiting proposal that Milo didn't file, select **Approve proposal**, then **Approve proposal with passkey**, and confirm.

On a phone, passkeys need HTTPS, so use a tunnel:

1. Start `make tunnel` in a second terminal and note the `https://` host it prints.
2. Start the Worker with that origin so the passkey is bound to that host: `scripts/dev.sh --var APP_ORIGIN:https://<host>`.
3. Open `https://<host>/login` on the phone and follow steps 3 to 5 above. The passkey is made for that host, so a new tunnel host needs a new passkey.

The laptop path was run in a headless Chrome with a virtual authenticator, for screenshots. No person has run either path ([What a person has tested](testing-status.md)).

## Run the tests

| Test | What it checks |
|---|---|
| `test/approvals/webauthn.test.ts` | The verifier with a software passkey: a valid assertion, a wrong origin, a replayed challenge, another proposal, another firm, the other decision, a counter that went backwards, another passkey's signature, and the attestation format the database rebuilds |
| `test/approvals/webauthn-hardening.test.ts` | The review's parsing rules: attestation "none" only, trailing bytes, duplicate and malformed CBOR, key import, curve, RSA limits, credential id lengths, user presence, `crossOrigin`, reserved flags, strict DER, and the RS256 path |
| `test/console/signoff.test.ts` | The console routes end to end against a fake database: registration, sign-off, removal, the filer refused, the session path refused by default, a missing `APP_ORIGIN`, the key mismatch log line, the content security policy, and the markup lint |
| `test/console/approval-outcome.test.ts` | The proposal page after approval, decline, and expiry, and the signing passkey's name |
| `test/approvals/a2h-proposal.test.ts` | The AUTHORIZE request, the RESPONSE, and the EXPIRED status, and that the text holds no personal data |
| `test/approvals/jobs.test.ts` | The approvals job with a fake sender: the claim, the checks at send time, reason codes, and the scheduled handler's routing |
| `test/approvals/what-happened.test.ts` | What the assistant says after a proposal is approved, declined, expired, or still waiting |
| `test/approvals/seed-signoff.test.ts` and `migration-rules.test.ts` | The seed never touches the session switch, and the database rules a stack run can't show alone |
| `test/console/alternative-time.test.ts` | Approving a different time through the console against a fake database: which times the page offers, the session path, each fixed limit's message, a challenge that doesn't match its binding, a time changed after signing, and the record and the policyholder's sentence afterwards |
| `test/stack/alternative-time.test.ts` | The same against the real local database: a passkey approval through the app and the record it leaves, the stored assertion checked again for that time and no other, a forged attestation, a swapped time, the ordinary path spending the challenge, a replay, a visit booked in between, each fixed limit, and who is refused |
| `test/stack/approvals.test.ts` | The same against the real local database, through `scripts/run-stack-tests.sh`, including the 30-minute rule with a real token, two concurrent requests with one assertion, the stored assertion checked again with the public key, the A2H page and who may read it, a mixed-up form refused with no alert while a real key mismatch still alerts, and the sweep of a stuck approval text both ways |

```sh
npm test
npm run test:stack
```

## The A2H module

The message types and a lifecycle for any A2H interaction are in `src/approvals/` too, and are pure TypeScript with no I/O.

| File | Contents |
|---|---|
| `types.ts` | Request, response, status, and evidence types, with the spec's field names |
| `lifecycle.ts` | Pure functions for each state change, plus request validation |
| `evidence.ts` | The decision evidence record, its canonical JSON form, and its SHA-256 digest |
| `gateway.ts` and `in-memory-gateway.ts` | The `ApprovalGateway` seam and an in-memory implementation for tests |
| `a2h-proposal.ts` | The mapping between a proposal and A2H messages |
| `webauthn.ts` and `signoff.ts` | Passkey verification, and the Worker's half of registration, sign-off, and removal |
| `jobs.ts` | Expiry and approval texts, run by the cron |

An AUTHORIZE request starts in `PENDING`, moves to `SENT`, then `WAITING_INPUT`, and ends `ANSWERED`, `EXPIRED`, `CANCELLED`, or `FAILED`. Its deadline is `ttl_sec` after it starts waiting, or `channel.expires_at` if that comes first. Its deadline default can only be DECLINE. An answer at or after the deadline is rejected with `ERR.EXPIRED`.

To use a remote A2H gateway, write a function that returns the six `ApprovalGateway` operations: map the three send operations to `POST /v1/intent`, `getStatus` to `GET /v1/status/{interactionId}`, and `cancel` to `POST /v1/cancel/{interactionId}`. Make sure it passes `params.extensions` through, and apply the deadline default yourself when it reports `EXPIRED`.
