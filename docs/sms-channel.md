# The SMS channel

The SMS channel connects the conversation core in `src/agent/` to text messages, through the Twilio Agent Connect SDK running inside the app's Worker on Cloudflare Workers. It lives in `src/channels/sms/`, and it answers one route, `POST /webhook`, which is where `make update-webhooks` points each firm's Twilio Conversation Orchestrator status callback.

This channel is built and tested automatically against fakes. It isn't switched on anywhere: reaching real phones needs your own US carrier registration for application-to-person messaging, which is left to you. No text message has been sent through it on a real Twilio account, and it hasn't run with a real model provider. The payloads it reads were written by hand from the SDK's types, and the Twilio side of every test is a local fake inside the Worker. Its route has served a real account once: on a real phone call on December 10, 2026, Twilio Conversation Orchestrator sent the call's events to `POST /webhook`, and the channel checked their signatures and ignored them as not SMS. The last sections list what that call confirmed and what a real account still has to confirm.

## How a message flows

```mermaid
sequenceDiagram
    participant P as Policyholder
    participant CO as Conversation Orchestrator
    participant W as Worker (POST /webhook)
    participant DB as Supabase (as the firm's agent)
    participant AC as Agent Connect SMS channel
    participant M as Model

    P->>CO: Text message to the firm's number
    CO->>W: COMMUNICATION_CREATED webhook, signed
    W->>W: Check the signature, read the event, route the firm
    W-->>CO: 200 accepted
    Note over W: The rest runs under waitUntil
    W->>DB: Sign in as the firm's agent account
    W->>DB: inbound_event_claim
    W->>DB: channel_conversation_record
    W->>AC: processWebhook(body)
    AC->>CO: Read the conversation's participants
    AC->>W: onMessageReady(message, session)
    W->>DB: conversation_state_load
    W->>M: handleTurn (classifier, then model and tools)
    W->>DB: Tool calls through the audited functions
    W->>AC: sendResponse(session, reply)
    AC->>CO: SEND_MESSAGE action
    CO->>P: The reply
    W->>DB: conversation_state_save, receipt_record, inbound_event_complete
```

The Worker checks, in this order, and does no work for a request that fails a check:

1. The method is `POST` and the body is at most 64 KiB. A larger body is refused unread.
2. The `X-Twilio-Signature` header is valid for the URL, and the `bodySHA256` query parameter matches the body. The signature is checked with the webhook signing key when the request carries `X-Twilio-Webhooks-Signature-Settings`, and with the auth token when it doesn't (see "How the signature is checked"). A failure gets 403.
3. The body is an SMS `COMMUNICATION_CREATED` event with an event id, a conversation id, and an E.164 sender. Any other event is acknowledged with 200 and ignored, and so is a message one of the firms' own numbers sent.
4. The firm is routed (see the next section). A refusal gets 403 and a routing error in the log.

Then the Worker answers 200 and runs the turn under `ctx.waitUntil`. Before the turn, it claims the event (see "How duplicates are handled") and records which Twilio conversation the message belongs to (see "Which conversation belongs to the firm").

`POST /webhook` is routed in `src/worker.ts` before the web app, so the app's cookie session, same-origin check, and 4 KiB form limit never apply to it. It gets every binding except the service-role key and the reset dispatch token.

The SDK's own server (`TACServer`) is built on Fastify and isn't used. The Worker hands the parsed body to `SMSChannel.processWebhook` itself. `processWebhook()` returns before the SDK's `onMessageReady` callback finishes, so the Worker doesn't treat its return as the end of the turn. The callback records the turn it starts on the delivery that caused it, and the Worker waits for that. The delivery reaches the callback through `AsyncLocalStorage`, so two webhooks for one conversation on one isolate can't swap turns.

## How the signature is checked

The channel uses the same check as the voice channel, in `src/channels/webhook-signature.ts`. [docs/twilio-setup.md](twilio-setup.md) explains the signing key that `make setup-twilio` creates and every assumption in the computation.

| Request | Checked with | With no matching secret configured |
|---|---|---|
| Carries `X-Twilio-Webhooks-Signature-Settings` | The signing key it names, if that's `TWILIO_WEBHOOK_SIGNING_KEY_ID`, and the algorithm it names, `HMAC_SHA1` or `HMAC_SHA256` | Refused. The auth token is never tried. |
| Doesn't carry it | `TWILIO_AUTH_TOKEN` with HMAC-SHA1 | Refused |

With `TWILIO_REQUIRE_SHARED_KEY_SIGNATURE=true`, a request without the header is refused even when the auth token is set. The Worker starts with the signing key only, the auth token only, or both. With neither, it refuses every webhook and says why in the error log the first time a webhook arrives.

Every check, accepted or refused, writes one log line. For a webhook signed with the signing key it reads:

```json
{"event":"webhook.signature","outcome":"accepted","route":"/webhook","secret":"shared_key","algorithm":"HMAC_SHA256","reason":"valid","url_basis":"configured_public_host","beta_settings_header":false}
```

The line never holds a secret, a signature, or the key id. `beta_settings_header` is true when the request carries the header name from the feature's public beta, `X-Twilio-Webhook-Signature-Settings`, which the check doesn't trust.

A tunnel or proxy can change the scheme the Worker sees. Behind a Cloudflare quick tunnel, `wrangler dev` gets `http://<host>/...` for a request Twilio sent to, and signed over, `https://<host>/...`. So the check also tries the public HTTPS address: `https://` on `TWILIO_VOICE_PUBLIC_DOMAIN` with the request's path and query, then the URL as received, then the received URL with `http` changed to `https`. That's safe because every one of these is still checked against the secret, so an extra address only helps a request that was signed with the secret for that exact address. The host comes from configuration or the received URL only, never from a header such as `X-Forwarded-Host`, `X-Forwarded-Proto`, or `CF-Visitor`. `url_basis` in the log line says which address matched: `configured_public_host`, `received`, or `received_https`.

## How a firm is routed

The firm comes only from server-side configuration. The routing table is built from two values per firm in the Worker's environment, the same names `make setup-twilio` writes to `.env`:

| Value | Example key |
|---|---|
| The firm's Conversation Configuration id | `TWILIO_CONVERSATION_CONFIGURATION_ID_HARBOR_RIDGE` |
| The firm's Twilio number | `TWILIO_PHONE_NUMBER_HARBOR_RIDGE` |

The event's configuration id (when the payload carries one) and its SMS recipient numbers are looked up in that table. The message text is never read for routing, and neither is anything else the sender controls. The rules all fail closed:

1. Every identifier the event carries must map to a firm.
2. They must all map to the same firm. A configuration id from one firm and a number from another is refused.
3. At least one identifier must be present.
4. The firm must have a Conversation Configuration id.
5. If two firms share a number or a configuration id, the table routes nothing.

An event that carries a configuration id and no SMS recipient is routed by the id alone. The multi-tenant blueprint requires the called number on every message, and we didn't make the app match it, because the Agent Connect SDK (2.8.0) plans for a `COMMUNICATION_CREATED` payload with no recipients. Its type marks `data.recipients` as optional, and `MessagingChannel` reads `payload.data?.recipients ?? []` and, when no recipient is on the channel, finds the firm's number from the conversation's participants instead of dropping the message. Until a real payload shows that the called number is always there, requiring it could refuse every real text. The configuration id is set by Twilio and covered by the signature, and a number that is present must still name the same firm.

After routing, the Worker signs in as that firm's agent account and checks in the database that the account's one active membership is the agent role in the firm with the routed slug. The firm id the turn uses comes from that membership. The SDK's view of the message is checked too: if it reports a different sender, conversation, or firm number than the routed event, the turn stops.

Each firm gets its own Agent Connect instance, built from its own Conversation Configuration id. One instance means one Conversation Configuration, which means one Twilio Conversation Memory store, so one firm's instance can't read another firm's memory. Instances are built the first time a firm's message reaches an isolate, then cached by firm.

## Which conversation belongs to the firm

After the claim, the Worker records the message's conversation id (`data.conversationId` from the signed body) in `channel_conversations` for the routed firm, through `channel_conversation_record` under the agent's session. The database links the policyholder when one in the firm has the sender's number. The first message in a conversation adds a row and an audit row, and each later one moves its last-seen time.

That table is how the Twilio Conversation Intelligence webhook finds the firm a result belongs to, since one Conversation Intelligence configuration serves every firm ([docs/twilio-setup.md](twilio-setup.md)). The firm comes from the channel's routing, never from the conversation id itself.

A conversation id is unique across firms. One already recorded for another firm is refused with `VL004`, and the Worker treats it as a routing error: it logs `sms.routing_refused` with the reason `conversation_of_another_firm`, marks the event completed with the outcome `routing_refused`, and runs no turn and sends no reply. Twilio already has its 200 by then. Any other failure to record the conversation is logged as `sms.records_failed`, and the turn goes on.

## How duplicates are handled

Twilio retries webhooks, and the SDK's own duplicate check lives in one isolate's memory. A retry that lands on another isolate would run the turn again. So the Worker claims each event in the database before it does any work, through the audited `inbound_event_claim` function, under the agent's session.

| Claim answer | What the Worker does |
|---|---|
| `claimed` | Runs the turn, then marks the event completed with `inbound_event_complete` |
| `duplicate` | Stops. The event was completed (or given up after 5 attempts). |
| `in_progress` | Stops. Another delivery claimed it less than 2 minutes ago. |

The `inbound_events` table has a primary key on the firm and the event id, so event ids are scoped by firm. The event id is `data.id` from the signed body. A claim older than 2 minutes is taken over, which covers a turn that died partway. That turn may have written before it died. A rerun then finds the appointment already changed (an "already confirmed" reply, or a refused reschedule) and doesn't repeat the write.

## The time budget

Cloudflare documents that `ctx.waitUntil()` "can extend execution for up to 30 seconds after the response is sent," a limit shared by every `waitUntil` call in the request ([Context API](https://developers.cloudflare.com/workers/runtime-apis/context/), page dated November 18, 2026, read December 10, 2026). The channel designs a turn to finish in 25 seconds and logs `sms.turn_over_deadline` for one that runs longer. The deadline doesn't cancel the turn. The platform does that at 30 seconds.

A cold turn makes these calls in sequence: the agent sign-in and membership check, the event claim, the Conversation Configuration read (once per isolate per firm), the participant read, the state load, up to 1 classifier call and 4 model calls, the tool calls, the reply, and three writes. Only real traffic can say how close that comes to 25 seconds.

## Agent credentials

The SMS path never uses the service role. It signs in with the public anon key as the routed firm's own agent account, so row-level security and every audited function see the agent as the caller.

| Binding | What it holds | Secret |
|---|---|---|
| `AGENT_ACCOUNT_EMAIL_<FIRM>` | The firm's agent account email | No |
| `AGENT_ACCOUNT_PASSWORD_<FIRM>` | That account's password | Yes |

Locally, `make seed` (which runs `npm run seed`) writes the seed plan's fictional values for all four firms to `.dev.vars` (mode 600, git-ignored), which `make dev` passes to `wrangler dev` after the values in `.env`. In a deployment, each password would be a Worker secret. Each isolate signs in once per firm and reuses the session until a minute before it expires. Neither value is ever logged, and no error message includes them.

We chose a stored password over a stored refresh token. Supabase rotates refresh tokens when they're used, so one stored token would stop working after the first isolate refreshed it, and every other isolate would be locked out. The tradeoff is a long-lived password in the Worker's secrets. Anyone who reads it can act as that firm's agent. The agent role limits what that means: confirm, reschedule within policy, file proposals, record handoffs and receipts, and keep conversation state, in that one firm, with no web app sign-in. Rotating it means changing the account's password in Supabase and the secret together.

## STOP

A text that is only STOP, or another of Twilio's default opt-out keywords, never reaches the conversation core. The channel opts the sender's number out of texts with `contact_opt_out_by_phone`, sends one reply saying no more automated texts will come, and completes the event with the outcome `opted_out`. A longer message such as "cancel my inspection" is still a turn. [docs/reminders.md](reminders.md) has the keyword list and what an opt-out does to waiting reminders. Like everything on this channel, it's tested automatically against fakes and reaches real phones only after your own carrier registration (see "No person has tested this channel").

## What the turn writes

Every write goes through an audited function under the agent's session.

| Function | What it records | Permission |
|---|---|---|
| `inbound_event_claim`, `inbound_event_complete` | The processed event, for idempotency | `conversations.record` |
| `conversation_state_load`, `conversation_state_save` | The turn count, unclear turns in a row, turns in a row without an action, tokens used, offered slots, and the actions the assistant completed, per firm and policyholder, for 24 hours. The transcript isn't stored. | `conversations.record` |
| `channel_conversation_record` | The Twilio conversation the message belongs to, for this firm | `channel_conversations.record` |
| `handoff_record` | A handoff, through the Supabase port's `recordHandoff` | `handoffs.create` |
| `handoff_record_unmatched` | A handoff for a sender whose number isn't a policyholder's in the firm | `handoffs.create` |
| `receipt_record` | The turn's model, tokens (with the prompt cache's reads and writes), latency, tool calls, outcome, SMS segments both ways, the characters Conversation Orchestrator ingested, and the turn's timing: model calls, the classifier's time, and the summed model and tool call times. The database prices the receipt from this usage. | `receipts.create` |

A turn that found no appointment or claim (an unknown sender, or no upcoming inspection) writes no receipt and no state, since a receipt needs an appointment or a claim.

### What the stored state carries

A voice call keeps the actions it completed (a confirmation, a move, a proposal, a handoff, or times it offered) in memory, and the conversation record in the system prompt lists them each turn. A text message starts a new turn on a new request, so the SMS channel stores the same list, with the turns in a row that ended without an action. On the next message, the record lists what the assistant already did, and a reply that denies one of those actions is replaced, as it is on a call. Without the list, a text message after a reschedule could be answered as if nothing had moved.

`conversation_state_save` accepts six keys and checks each one's shape:

| Key | What it holds | Bounds |
|---|---|---|
| `turns`, `unclear_turns_in_row`, `tokens_used` | Counters | Whole numbers of 0 or more |
| `turns_without_action` | Turns in a row that ended without an action | 0 to 100 |
| `offered_slots` | The times last offered, with their slot ids | At most 9 |
| `completed_actions` | The actions completed for this appointment, newest last, in the shape of `CompletedAction` in `src/agent/prompt.ts` | At most 8, each a known kind with its own keys and ISO timestamps |

Anything else, such as an unknown action kind, an extra key in an action, or a time that isn't a timestamp, is refused, and the stored state stays as it was. The Worker reads the state back defensively too and drops any action it can't read. The list follows one appointment: when the conversation moves to another appointment, it starts empty.

A text written before the last list of times was sent doesn't book from that list at once. The time is read back first ([docs/agent.md](agent.md#what-they-heard-or-saw)). The Worker reads when it was written from the event's `createdAt`. That field is in the Agent Connect SDK's type, and hasn't been checked against a payload from a real account. Without it, the number is read on the last list.

A sender whose number no policyholder in the routed firm has still gets the usual reply, which asks them to call the number on their claim letter. The turn sets the `unknown_sender` flag, and the Worker records a handoff for the number with `handoff_record_unmatched`, so a person can follow up. The handoff holds the sender's number in place of a policyholder, with the reason `unknown_number`. The database records at most one per number per firm in 24 hours, so a wrong number or spam adds one row a day, and it records none for a number a policyholder has. The number is personal data. The handoff stores it, every active member of the firm can read it there, and the Worker never logs it: `sms.unknown_sender` names only the firm, the event, and the database's answer. The database prices each receipt from its usage at list prices. This path can't measure Conversation Memory generation, so its receipts are marked as having partial usage. [docs/receipts-and-costs.md](receipts-and-costs.md) lists what's measured and the price list. Staff see open handoffs on the handoffs page (`/handoffs`), where admins, supervisors, and adjusters can claim and close them.

## Telemetry

The Agent Connect SDK sends usage events to Segment unless `TAC_ANALYTICS_DISABLED` is `true`. `wrangler.toml` sets it, and the channel refuses to build an Agent Connect instance unless the binding is `true`. The Workers-runtime test checks that no request reaches `api.segment.io`, and that with the value set to `false`, nothing reaches Twilio or Segment at all.

## The auth token and the SDK

The Agent Connect SDK (2.8.0) refuses a configuration whose `authToken` is empty, but nothing it runs on this path uses the token. Its requests to Twilio carry the API key. It reads the token only in its own server's signature checks (`TACServer`, which the Worker doesn't use) and in `getBasicAuthCredentials`, which nothing in the SDK calls. So when `TWILIO_AUTH_TOKEN` is empty, the channel gives the SDK a fixed placeholder string (`SDK_AUTH_TOKEN_PLACEHOLDER` in `src/channels/sms/agent-connect.ts`). It's no credential. If a later SDK version sent it to Twilio, that request would fail with 401, and no webhook is ever checked with it. Check this again on every SDK upgrade.

## The model

`AGENT_MODEL` picks the model, and `wrangler.toml` sets `scripted`.

| Value | Model | Needs |
|---|---|---|
| `scripted` | The rule-based model in `src/agent/rule-based-model.ts`. It confirms on "yes," lists slots on "move," reschedules on "1," "2," or "3," files a cancellation proposal on "cancel," and hands off on "person." A request that names a day lists slots from that day, or files a proposal for a weekend day or an evening ([docs/agent.md](agent.md)). | Nothing |
| `anthropic` | The Anthropic Messages API, through `src/agent/anthropic-model.ts` | `ANTHROPIC_API_KEY` (a secret), and optionally `ANTHROPIC_MODEL` (default `claude-haiku-5-5`) |

Any other value, or `anthropic` with no key, fails the turn with a configuration error in the log. The topic classifier uses the same provider with an output limit of 5 tokens.

## Bundle size

Adding the SDK to the main Worker took `npm run bundle:check` from 956.54 KiB (195.09 KiB gzip) to 11,679.96 KiB (1,252.64 KiB gzip). Cloudflare's [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) page (dated November 25, 2026, read December 10, 2026) lists a Worker size of 64 MiB uncompressed on both the Free and Paid plans, and says "There is no compressed size limit. Only the uncompressed bundle size counts." The bundle fits on both plans. The same page lists a 1 second startup limit. The spike measured 51–77 ms of startup CPU locally for the SDK alone, and the main Worker's startup hasn't been measured on Cloudflare.

## Run the tests

```sh
npm test
npm run test:stack
```

`npm test` runs the channel with fakes (`test/sms/channel.test.ts`) and in the Workers runtime under Miniflare with the real SDK (`test/sms/workers-runtime.test.ts`). The stack suite (`test/stack/sms.test.ts`) runs the real Worker under Miniflare against the separate local test stack (`supabase/test-stack`). The Workers-runtime test also delivers a webhook signed with the signing key to a Worker with no auth token, and checks that one signed with the auth token is refused when `TWILIO_REQUIRE_SHARED_KEY_SIGNATURE` is true, with no secret in any log line. In both Miniflare tests, every Twilio call is answered by a fake inside the Worker, and Miniflare's `outboundService` refuses and records anything else. The stack suite lets only the local Supabase host through.

## No person has tested this channel

No text has been sent to or received from a real phone. US carriers deliver application texts only from a number registered for application-to-person messaging. The channel is built and tested automatically against fakes of Twilio's services, and switching it on with your own registration is left to you. [What a person has tested](testing-status.md) has the full table.

## What a real call has confirmed

Confirmed on December 10, 2026, on the first conversation of the real phone calls ([docs/voice-channel.md](voice-channel.md)):

- Conversation Orchestrator sent the call's events to `POST /webhook`, 38 of them in a 65 second call.
- They arrived signed with the shared key (`"secret":"shared_key","algorithm":"HMAC_SHA256"`) and passed the check, so the signing Rule applies to Conversation Orchestrator's webhooks.
- The channel acknowledged each one with 200 and logged `sms.ignored`, since none was authored on SMS.

## What a real Twilio account still has to confirm

- The real `COMMUNICATION_CREATED` payload for an inbound SMS, including whether it carries the Conversation Configuration id, how it names recipients, and whether `data.id` stays the same across retries.
- That an inbound SMS reaches `/webhook` signed with the signing key, as the call's events did. No SMS was sent on that run.
- How Twilio retries a webhook that gets 403 (a routing refusal) or a slow 200, and how often.
- That the Actions API accepts the `SEND_MESSAGE` request the SDK builds, and how the participant reconciliation paths behave, since the fakes always return a clean participant list.
- Real latency for a cold turn under the 30 second `waitUntil` limit.
- That a firm's Conversation Configuration and number reach only that firm's Conversation Memory store, end to end.
