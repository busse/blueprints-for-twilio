# Provenance

This file says where the repository's patterns came from.

## The app's scaffold

The scaffold of the app was adapted from an earlier multi-tenant app by the same author: the Worker and server-rendered pages, the local Supabase stack, row-level security with audited functions for every write, the seed and reset jobs, and the CI layout. No file was copied unchanged. Every carried file was rewritten for the firm and appointment model, and the scheduling model, the firm console, and everything about Twilio were written for this repository.

## Blueprint template structure

The structure of `blueprints/template/` follows the [Twilio Agent Connect and Amazon Bedrock AgentCore reference project](https://github.com/aws-samples/sample-bedrock-agentcore-twilio-agent-connect-reference), which is published under the MIT-0 license. The commit read was `ff185d2`.

No text or code was copied. These patterns were adapted and rewritten in TypeScript or in this repo's own words:

| Pattern | Files in this repo | Source files in the reference |
|---|---|---|
| Makefile as the single entrypoint, with grouped targets and a help target | `blueprints/template/Makefile` | `Makefile` |
| `.env.example` in numbered sections, with `[auto]` values written by the setup targets | `blueprints/template/.env.example` | `.env.example` |
| Idempotent, resumable creation of the Twilio resources, with a separate webhook update mode | `blueprints/template/scripts/setup-twilio.ts`, `blueprints/template/scripts/lib/` | `scripts/setup-twilio-tac.sh` |
| Teardown in reverse dependency order that clears each id from `.env` | `blueprints/template/scripts/destroy-twilio.ts` | `scripts/destroy-twilio.sh` |
| README section order, from architecture to license | `blueprints/template/README.md` | `README.md` |
| Security, compliance, contributing, and coding assistant pages | `blueprints/template/SECURITY.md`, `COMPLIANCE.md`, `CONTRIBUTING.md`, `AGENTS.md` | `SECURITY.md`, `COMPLIANCE.md`, `CONTRIBUTING.md`, `AGENTS.md` |
| Architecture page and a timed workshop guide | `blueprints/template/docs/architecture.md`, `blueprints/template/docs/workshop-guide.md` | `docs/architecture.md`, `docs/workshop-guide/README.md` |

The Twilio API endpoints and the read-only fields the webhook update removes come from the reference's setup and teardown scripts. Everything specific to AWS, Python, and the reference's airline scenario was left out.

## Twilio setup scripts

The Makefile, `.env.example`, and the Twilio scripts in `scripts/twilio/` follow the structure and API usage of the [Amazon Bedrock AgentCore and Twilio Agent Connect reference](https://github.com/aws-samples/sample-bedrock-agentcore-twilio-agent-connect-reference) at commit `ff185d2`. That project is published under the MIT No Attribution license (MIT-0). No file was copied. The shell and Python logic was rewritten in TypeScript, and the prose is new.

| What was adapted | Files in this repo | Source files in the reference |
|---|---|---|
| A Makefile as the single entrypoint, with a help target and setup, Twilio, and destroy targets | `Makefile` | `Makefile` |
| A sectioned `.env.example` with values you fill in and values marked `[auto]` that setup writes | `.env.example` | `.env.example` |
| Endpoints and request bodies for the API key, the Conversation Memory store, the Conversation Intelligence configuration, and the Conversation Configuration | `scripts/twilio/twilio-api.ts`, `scripts/twilio/resource-bodies.ts` | `scripts/setup-twilio-tac.sh` |
| Polling an operation status URL until it completes or fails, and finding a new Conversation Configuration's id by its display name | `scripts/twilio/twilio-api.ts` | `scripts/setup-twilio-tac.sh` |
| Updating webhooks by reading a configuration, merging, removing read-only fields, and writing it back, plus the phone number lookup and voice webhook update | `scripts/twilio/setup.ts`, `scripts/twilio/resource-bodies.ts` | `scripts/setup-twilio-tac.sh` |
| Skipping resources already recorded in `.env` and writing each id as soon as it's created | `scripts/twilio/setup.ts`, `scripts/twilio/env-file.ts` | `scripts/setup-twilio-tac.sh` |
| Deleting in reverse order, treating a 404 as already deleted, and clearing ids from `.env` | `scripts/twilio/destroy.ts` | `scripts/destroy-twilio.sh` |

Changed on the way over:

- Resources are created per firm. Each firm gets its own Conversation Memory store and Conversation Configuration. The API key and the Conversation Intelligence configuration are shared.
- Phone numbers are optional per firm.
- The reference retried a taken name with a numbered suffix. These scripts stop and report the error instead, so a rerun never creates a second copy.
- Destroy asks for `--yes` in place of an interactive prompt, and stops at the first failure.
- Dry run, a read-only status command, a pre-flight check that reports every missing value at once, output masking, and unit tests against a fake API are new.

## SMS channel

The SMS channel in `src/channels/sms/` runs the Twilio Agent Connect TypeScript SDK (`twilio-agent-connect` 2.8.0, MIT license) and the `twilio` helper library (5.13.1, MIT license) inside the Worker. Both are npm dependencies at those exact versions. No SDK file was copied or patched.

The channel was carried over from this repo's own SMS spike, `spikes/agent-connect-workers/`, and rewritten for firms:

| What was carried over | Files in this repo | Spike files |
|---|---|---|
| The Wrangler alias from `pino` to its Node build | `wrangler.toml`, `test/workerd/wrangler.*.toml` | `wrangler.toml` |
| Mounting `SMSChannel.processWebhook` without the SDK's server, and checking the signature with `twilio.validateRequestWithBody` over the URL with its `bodySHA256` parameter | `src/channels/sms/handler.ts`, `signature.ts`, `agent-connect.ts` | `src/worker.ts`, `src/agent-connect-runtime.ts` |
| Waiting on the turn's own signal from `onMessageReady`, since `processWebhook()` returns first | `src/channels/sms/agent-connect.ts` | `src/agent-connect-runtime.ts` |
| A fetch interceptor and fake Conversation Orchestrator answers inside the Worker, with Miniflare's `outboundService` as a second net | `test/workerd/outbound.ts` | `src/outbound-interceptor.ts`, `src/fake-twilio.ts` |
| A signed-webhook builder on `node:crypto`, and Miniflare started from the Wrangler bundle | `test/sms/helpers.ts`, `test/sms/workers-runtime.test.ts` | `test/twilio-signing.ts`, `test/spike-worker.ts` |

Changed on the way over:

- One Agent Connect instance per firm, each from that firm's Conversation Configuration id, in place of one per isolate.
- Tenant routing, agent sign-in, idempotency in the database, conversation state, handoffs, and receipts are new.
- The Worker acknowledges first and runs the turn under `ctx.waitUntil`. The spike awaited the turn before it answered.
- The turn reaches its delivery through `AsyncLocalStorage`. The spike kept one waiter per conversation id.
- The classic form-encoded Messaging webhook route from the spike was left out.

## Voice channel

The voice channel in `src/channels/voice/` runs the same Twilio Agent Connect TypeScript SDK (`twilio-agent-connect` 2.8.0) and `twilio` helper library (5.13.1) as the SMS channel. No SDK file was copied or patched.

It was carried over from this repo's own voice spike, `spikes/agent-connect-voice/`, and rewritten for firms:

| What was carried over | Files in this repo | Spike files |
|---|---|---|
| The `ws` module replacement and its Wrangler alias | `src/channels/voice/ws-module-replacement.ts`, `wrangler.toml` | `src/ws-module-replacement.ts`, `wrangler.toml` |
| The adapter that makes a Workers WebSocket look like a Node `ws` socket | `src/channels/voice/node-style-socket.ts` | `src/node-style-socket.ts` |
| One Durable Object per call, named by `CallSid`, accepting the socket without hibernation | `src/channels/voice/call-session.ts`, `src/worker.ts` | `src/call-session-object.ts`, `src/worker.ts` |
| Signature checks on form webhooks and on the socket upgrade, and routing callbacks by `CallSid` | `src/channels/voice/signature.ts`, `src/channels/voice/webhook.ts` | `src/worker.ts` |
| A fake Conversation Relay client, signed forms on `node:crypto`, and Miniflare started from the Wrangler bundle | `test/channels/voice/fake-conversation-relay.ts`, `test/channels/voice/workers-runtime.test.ts` | `test/fake-conversation-relay.ts`, `test/twilio-signing.ts`, `test/spike-worker.ts` |

Changed on the way over:

- Tenant routing by the called number, the single-use socket token, the agent session, spoken replies, conversation state, the call's one receipt, and the silence and time limits are new.
- The adapter drops the error event workerd fires after a clean close, which the spike saw on every call.
- The spike's diagnostic and hang-up routes were left out. The test Worker reports what it needs through test-only routes.
- The spike's stub agent was replaced by the conversation core.

## Agent Connect on Workers blueprint

`blueprints/agent-connect-on-workers/` started as a copy of `blueprints/template/` and keeps its structure. Its integration code was cut from this repo's own SMS and voice channels and trimmed to one fictional shop with no database. No code was taken from outside this repo. It runs the same `twilio-agent-connect` 2.8.0 SDK, unpatched.

| What was carried over | Files in the blueprint | Files in this repo |
|---|---|---|
| The signature check: the settings header, HMAC-SHA1 and HMAC-SHA256, constant-time comparison, `bodySHA256`, the public HTTPS address candidates, and the auth token fallback | `src/signature.ts` | `src/channels/webhook-signature.ts`, `src/channels/sms/signature.ts`, `src/channels/voice/signature.ts` |
| Mounting `SMSChannel.processWebhook` without the SDK's server, and waiting on the turn the `onMessageReady` callback starts, through `AsyncLocalStorage` | `src/sms.ts`, `src/agent-connect.ts` | `src/channels/sms/agent-connect.ts`, `src/channels/sms/handler.ts` |
| The voice routes, routing by `CallSid` to one Durable Object, and the socket upgrade admitted on its call token when there's no auth token | `src/voice-webhooks.ts`, `src/worker.ts` | `src/channels/voice/webhook.ts`, `src/worker.ts` |
| The call's Durable Object: the TwiML with the token, `accept()` without hibernation, streaming tokens, interrupts, the `end` message, and the action callback | `src/call-session.ts` | `src/channels/voice/call-session.ts` |
| The single-use call token, the socket adapter, and the `ws` replacement | `src/call-token.ts`, `src/node-style-socket.ts`, `src/ws-module-replacement.ts` | `src/channels/voice/call-token.ts`, `node-style-socket.ts`, `ws-module-replacement.ts` |
| The telemetry refusal and the SDK auth token placeholder | `src/agent-connect.ts` | `src/channels/sms/agent-connect.ts`, `src/channels/voice/agent-connect.ts` |
| The model seam and the Anthropic Messages API over `fetch` | `src/assistant.ts`, `src/anthropic-model.ts` | `src/agent/model.ts`, `src/agent/anthropic-model.ts` |
| The `pino` and `ws` Wrangler aliases | `wrangler.toml` | `wrangler.toml` |
| A fetch fake inside the Worker, Miniflare from the Wrangler bundle with `outboundService` as a second net, and the Conversation Relay message shapes | `test/claim.test.ts`, `test/claim/` | `test/channels/voice/workers-runtime.test.ts`, `test/channels/voice/outbound.ts`, `test/channels/voice/fake-conversation-relay.ts` |
| Request bodies for the Conversation Orchestrator configuration and the summary rule, sending the API key on every request after the key exists, and the destroy order | `scripts/lib/twilio-api.ts`, `scripts/setup-twilio.ts`, `scripts/destroy-twilio.ts` | `scripts/twilio/resource-bodies.ts`, `scripts/twilio/credentials.ts`, `scripts/twilio/setup.ts` |
| The Cloudflare quick tunnel script | `scripts/tunnel.sh` | `scripts/tunnel.sh` |

Changed on the way over:

- One shop and one number, with no tenants, routing table, agent sign-in, Supabase, conversation state, handoffs, or receipts.
- The assistant answers from a fact sheet in memory, with a rule-based stand-in by default. The scheduling core, its tools, and its guardrails were left out.
- The SMS webhook is held open until the reply is sent, and duplicate events are remembered in the isolate's memory only. The app acknowledges first, runs the turn under `ctx.waitUntil`, and claims each event in its database.
- The Conversation Intelligence configuration has the summary rule only. The app's real-time sentiment rule was left out.
- The call object keeps the 10 minute limit and drops the app's silence timers, settle window, spoken-date rewriting, and status callback route.
- The signature check drops the shared-key-required switch, the beta header note, and the per-isolate configuration log line.
- The template's ngrok tunnel was replaced with a Cloudflare quick tunnel, and `make dev`, `make tunnel`, `make update-webhooks`, and `make bundle-check` were added next to the template's targets.

## Multi-tenant Agent Connect blueprint

`blueprints/multi-tenant-agent-connect/` follows the structure of `blueprints/agent-connect-on-workers/`. Its integration code was cut from this repo's own SMS channel and database, and trimmed to two fictional clinics that read one thing each. No code was taken from outside this repo. It runs the same `twilio-agent-connect` 2.8.0 SDK, unpatched.

| What was carried over | Files in the blueprint | Files in this repo |
|---|---|---|
| Tenant routing from server-side configuration, with every rule failing closed and a table with shared values routing nothing | `src/tenants.ts` | `src/channels/sms/routing.ts`, `src/channels/voice/call-routing.ts` |
| Signing in as the routed firm's agent account with the anon key, checking the membership's firm in the database, and caching the session per isolate | `src/tenant-session.ts` | `src/channels/sms/agent-session.ts` |
| One Agent Connect instance per firm, built from that firm's configuration id and cached by slug, with `AsyncLocalStorage` carrying the turn into `onMessageReady` | `src/agent-connect.ts` | `src/channels/sms/agent-connect.ts` |
| The signature check | `src/signature.ts` | `blueprints/agent-connect-on-workers/src/signature.ts` |
| Holding the SMS webhook open until the reply is sent, and remembering answered events in the isolate | `src/worker.ts` | `blueprints/agent-connect-on-workers/src/sms.ts` |
| Row-level security that denies by default, the SECURITY DEFINER membership helper, composite foreign keys on `(id, firm_id)`, the revoked default grants, and `table_security_report` | `supabase/migrations/` | `supabase/migrations/20261210120001_schema.sql` to `20261210120004_permissions.sql` |
| A fetch fake inside the Worker, Miniflare from the Wrangler bundle with `outboundService` as a second net, and signed webhooks on `node:crypto` | `fakes/`, `test/claim.test.ts`, `test/helpers.ts` | `blueprints/agent-connect-on-workers/test/claim/`, `test/workerd/` |

Changed on the way over:

- Two firms that read appointments, in place of four firms that schedule claims inspections. There are no writes, audited functions, roles beyond the agent, handoffs, receipts, or conversation state.
- The firm is decided by the called number, and a configuration id on the event must name the same firm. The app also routes an event that carries a configuration id alone.
- The assistant's tools are bound to the firm and the sender before the model runs, and the model's arguments are never read. Memory recall is called through `tac.retrieveMemory`, which the app doesn't use yet.
- The local seed creates the agent accounts in SQL with fixed local passwords, in place of the app's seed engine and `.dev.vars`.
- The local stack has its own project id and ports 54470–54479, and `make db-stop` deletes its data.

## Per-conversation receipts blueprint

`blueprints/per-conversation-receipts/` follows the structure of `blueprints/agent-connect-on-workers/`. Its pricing was cut from this repo's receipts and trimmed to one SMS business and one outcome. No code was taken from outside this repo.

| What was carried over | Files in the blueprint | Files in this repo |
|---|---|---|
| The versioned price list, with each line's source page and the date it was read, and the version in effect on a UTC date | `src/prices.ts` | `src/domain/prices.ts` |
| The cost function: one line per item, cache reads and writes taken out of the input line, integer rounding half up, and null or unpriced figures making a receipt partial | `src/costs.ts` | `src/domain/costs.ts` |
| SMS segment estimates and counting characters as code points | `src/meter.ts` | `src/domain/sms-segments.ts`, `src/agent/turn.ts` |
| Cost per saved outcome two ways, from the saving conversations and fully loaded | `src/outcomes.ts`, `src/report.ts` | `src/domain/outcomes.ts` |
| The usage report: leaf categories only, Twilio's `totalprice` as a check, products the receipts don't cover, and the parent categories | `scripts/usage-report.ts` | `scripts/twilio/usage-report.ts` |

Changed on the way over:

- One receipt per conversation, in place of one per turn grouped when reporting.
- Receipts live in D1 (SQLite through Miniflare locally) in place of Postgres, and are priced in TypeScript when written, in place of a database function. Triggers refuse every update, delete, and replacement.
- The price list holds only what a receipt can measure. Voice, transcription, Conversation Memory generation, and Conversation Intelligence operators were left out, and the usage report shows them.
- A figure that's absent, as opposed to null, is refused.
- The meter makes a cache figure null when any model call didn't report it. The app now does the same (`sumUsage` in `src/agent/turn.ts`). One difference is left: the app counts a call with no input tokens at all, such as its rule-based stand-in model, as nothing cached, where the meter makes the figure null.
- The segment estimate follows the same five rules as the app's `src/domain/sms-segments.ts`, written out a second time so the blueprint stays self-contained. `test/sms/segments.test.ts` checks that the two count the same segments.
- A saved appointment is a conversation that ended confirmed or rescheduled. The app also checks the appointment's current state and the proposal's decision.
- The usage report reads usage records from a file and sends no request. The app reads them from the API with the API key.

## Outbound reminders blueprint

`blueprints/outbound-reminders/` follows the structure of `blueprints/multi-tenant-agent-connect/`. Its code was cut from this repo's reminders, its outbound call routes, and its reminders migration, and trimmed to one fictional business and one scenario. No code was taken from outside this repo. It runs the same `twilio-agent-connect` 2.8.0 SDK, unpatched.

| What was carried over | Files in the blueprint | Files in this repo |
|---|---|---|
| Consent per channel, opt-outs, the fixed contact hours and quiet hours, the scheduler, the release under `for update skip locked`, attempts and retries, and the call's outcome recorded once | `supabase/migrations/20261211130001_outbound_reminders.sql` | `supabase/migrations/20261212200001_outbound_reminders.sql` |
| The reminders job and the reminder text | `src/reminder-job.ts` | `src/reminders/jobs.ts` |
| The Twilio Calls adapter, its form, and the `OUTBOUND_CALLS_ENABLED` switch | `src/ports.ts` | `src/reminders/voice-port.ts` |
| The identity check, its word lists, the opening, and the voicemail | `src/identity-check.ts` | `src/reminders/outbound-conversation.ts` |
| Spoken and texted opt-outs | `src/opt-out.ts` | `src/reminders/opt-out.ts` |
| The outbound routes' field checks, `AnsweredBy`, and the final status read as an outcome | `src/worker.ts` | `src/channels/voice/outbound.ts` |
| Giving the SDK the customer as `From` on an outbound call, and checking the reminder with the database before the greeting | `src/call-session.ts` | `src/channels/voice/call-session.ts` |
| Reading a choice among offered times in code | `src/rescheduling.ts` | `src/agent/slot-choice.ts` |
| Dates in the business's time zone | `src/local-time.ts` | `src/domain/time.ts`, `src/agent/messages.ts` |
| The call object, the socket token, the socket adapter, the `ws` replacement, and the signature check | `src/call-session.ts`, `src/call-token.ts`, `src/node-style-socket.ts`, `src/ws-module-replacement.ts`, `src/signature.ts`, `src/agent-connect.ts` | `blueprints/agent-connect-on-workers/src/` |
| The 14 answers from someone who isn't the policyholder | `test/units.test.ts` | `test/reminders/outbound-injection.test.ts` |
| Moving the business's time zone to test the contact hours at any time of day | `test/helpers.ts` | `test/stack/reminders.test.ts` |

Changed on the way over:

- One business with no tenants, roles, memberships, audit log, receipts, proposals, or console. Tables carry no firm id, and only the service role can read a table or call a function.
- The call uses the service role key through Supabase's REST API. The app signs in as each firm's agent account.
- The identity check holds no visit. A new function, `reminder_visit`, returns the visit only after the call recorded the outcome "answered" on that CallSid. In the app, the gate is handed the visit and trusted not to say it.
- Rescheduling is a closed-list intent model with a rule-based stand-in, and open times come from a database function, `open_times`, that `appointment_reschedule` checks against. The app runs the full conversation core, with policy checks, proposals, and handoffs.
- The TypeScript twin of the contact window was left out, since there's no console to explain a wait.
- There's no inbound text route. `handleTextOptOut` is where one plugs in.
- `reminder_cancel`, `contact_opt_out_record`, the receipt's direction, and the proposal-pending rule were left out.
- The call test's pass-through for the local stack answers a 204 with no body. Building a 204 with an empty string body fails, which the multi-tenant blueprint's test never met because its functions all return a value.

Brought back into the app since: the app's call now reads the visit through its own `reminder_visit`, refused until the call recorded the outcome "answered", and a sweep on the cron handles reminders left in `sending` (`supabase/migrations/20261214100001_reminder_visit_a2h_evidence_stuck_sends.sql`, [docs/reminders.md](docs/reminders.md)).
## Supervision loop blueprint

`blueprints/supervision-loop/` follows the structure of `blueprints/multi-tenant-agent-connect/`. Its code was cut from this repo's supervision loop, Conversation Intelligence webhook, conversation core, and setup scripts, and trimmed to one operator rule, one guidance kind, and one scenario. No code was taken from outside this repo.

| What was carried over | Files in the blueprint | Files in this repo |
|---|---|---|
| The operator definitions, the Create Operator request body, and the strict reader with its fixed vocabulary of reasons | `src/operators.ts` | `src/supervision/operators.ts` |
| The fixed rule that raises `rebooked_without_contractor_check`, with its severity from the third-party result | `src/flags.ts` | `src/supervision/flags.ts` |
| Guidance kinds with typed parameters, the parameter reader, the window check, the slot guard, and the prompt sentence | `src/guidance.ts` | `src/supervision/guidance.ts` |
| The webhook's order of steps, finding the firm through each firm's agent session, logging an unparsed result's shape, and recording flags | `src/intelligence-webhook.ts`, `src/worker.ts` | `src/channels/intelligence/handler.ts`, `src/channels/intelligence/index.ts`, `src/channels/intelligence/payload.ts` |
| The executor's rules for `list_open_slots` and `reschedule_appointment`, the guard before every reschedule, and the prompt's trusted sections | `src/turn.ts` | `src/agent/tools.ts`, `src/agent/turn.ts`, `src/agent/prompt.ts` |
| Open-slot candidates and wall-clock time in a time zone | `src/slots.ts` | `src/agent/slots.ts`, `src/domain/time.ts` |
| Reading guidance and contractor windows as the agent, never the staff note | `src/database.ts` | `src/agent/supabase-port.ts` |
| The supervision tables, `supervision_flag_record`, `supervision_rule`, `guidance_withdraw`, the parameter CHECK, and the read policies | `supabase/migrations/` | `supabase/migrations/20261212100001_supervision_loop.sql` |
| The supervisor's pages: the ruling form, the refusal messages, the colors, and the accessibility lint, and from the human approval blueprint, sign-in with an httpOnly cookie, the content security policy, and the page layout | `src/app.ts`, `src/pages.ts`, `src/ruling-form.ts`, `src/session.ts`, `src/styles.ts`, `test/accessibility.ts` | `src/console/supervision/`, `src/console/styles.ts`, `test/console/accessibility.ts`, `blueprints/human-approval-over-a2h/src/` |
| The rule-based model, trimmed to moving one inspection | `fakes/rule-based-model.ts` | `src/agent/rule-based-model.ts` |
| The operator setup with a dry run, the end-of-conversation rule, and keeping every other rule | `scripts/setup-operators.ts` | `scripts/twilio/supervision-operators.ts`, `scripts/twilio/resource-bodies.ts` |
| The signature check, trimmed to JSON bodies | `src/signature.ts` | `blueprints/multi-tenant-agent-connect/src/signature.ts` |
| The loop test's fake operators that answer from what happened, and the injection cases with a well-behaved and an obeying model | `fakes/operator-results.ts`, `fakes/obeying-model.ts`, `test/claim.test.ts` | `test/supervision/loop.test.ts`, `test/supervision/fixtures.ts`, `test/agent/supervision-injection.test.ts` |

Changed on the way over:

- `appointment_reschedule` checks active guidance in the database (`guidance_allows_slot`) for every caller and refuses a slot that breaks it with `VL010`. The app's `appointment_reschedule` now refuses an agent's slot that breaks guidance with `VL010` too, but checks the agent's account only, so a person can still book any time.
- Two operators and one rule, in place of three operators and two rules. The follow-through operator and its rule were left out.
- One guidance kind, `contractor_availability`, in place of two. Minimum notice was left out.
- No hand-raised flags, no audit log, no console pages, and two roles (agent and supervisor) in place of the app's role permissions table.
- The webhook reads the conversation id from `conversationId` or `data.conversationId` only, and keys a delivery on the SHA-256 of its body. It doesn't store the event. The app tries seven places, prefers an event id when one is present, and stores every event in `intelligence_events`.
- The webhook accepts JSON bodies with `bodySHA256` only. The app also checks form-signed bodies.
- Open slots skip the database's `policy_check`. The firm's business hours and weekdays are the only policy.
- The setup script reads `.env` with `process.loadEnvFile`, in place of the app's shared CLI helpers.
- The app's migration comment names `src/supervision/flag-rules.ts`, a file that doesn't exist. The rules are in `src/supervision/flags.ts`. The app's next migration, `20261214100001_reminder_visit_a2h_evidence_stuck_sends.sql`, records the correction, since a migration already applied isn't edited.

## Human approval over A2H blueprint

`blueprints/human-approval-over-a2h/` follows the structure of `blueprints/multi-tenant-agent-connect/`. Its code was cut from this repo's approvals module, console pages, and approval migrations, and trimmed to one business and one scenario, a weekend visit that needs a supervisor's approval. No code was taken from outside this repo. The A2H field names come from the specification at https://github.com/twilio-labs/Agent2Human, commit `961143a`.

| What was carried over | Files in the blueprint | Files in this repo |
|---|---|---|
| The WebAuthn verifier, the challenge derivation, and the attestation format, with every parsing rule from the security review | `src/webauthn.ts` | `src/approvals/webauthn.ts` |
| The Worker's half of registration and decisions, the configuration from `APP_ORIGIN`, and the operator's log line | `src/signoff.ts` | `src/approvals/signoff.ts` |
| The one browser script and its content security policy | `src/passkey-script.ts`, `src/app.ts` | `src/console/passkey-script.ts`, `src/index.tsx` |
| The sign-off and passkey pages | `src/pages.ts`, `src/app.ts` | `src/console/pages/approvals.tsx`, `src/console/pages/passkeys.tsx`, `src/console/router.tsx` |
| The AUTHORIZE request, the RESPONSE, the EXPIRED status, and the approval text | `src/a2h.ts` | `src/approvals/a2h-proposal.ts`, `src/approvals/types.ts` |
| Policy rules, proposals, passkey registration, the attested decision, removal, the open challenge limit, and expiry | `supabase/migrations/` | `supabase/migrations/20261210120003_audited_functions.sql`, `20261211200001_approval_signoff.sql`, `20261211200002_approval_signoff_fixes.sql` |
| The software passkey and the verifier tests | `test/software-authenticator.ts`, `test/webauthn.test.ts`, `test/webauthn-hardening.test.ts` | `test/approvals/` |
| What the assistant says about a proposal in each state | `src/assistant.ts` | `src/approvals/` and `docs/approvals.md` |

Changed on the way over:

- One business's scenario, with a second business to show the binding. Visits replace claims and appointments, and roles are admin, supervisor, scheduler, and agent.
- No session-only decision path, and no approval texts or text sender. A CHECK refuses a decided proposal that names no passkey.
- The decision stores the verified assertion, the attestation covers it, and the A2H RESPONSE carries it as evidence. The app records only which passkey signed.
- `proposal_decide_signed` takes the challenge value and refuses a mismatch with `assertion_invalid`, so a tampered form doesn't log a false key mismatch for the operator.
- Proposal ids and A2H message ids are UUIDv7, and the request's message id is stored so the RESPONSE can name it.
- The same-origin check compares with `APP_ORIGIN`, and the session isn't refreshed.

Brought back into the app since: the stored assertion under the attestation, the challenge value checked before the attestation, UUIDv7 proposal and message ids with the request's message id stored, and a console page that shows a settled proposal's A2H request and response (`supabase/migrations/20261214100001_reminder_visit_a2h_evidence_stuck_sends.sql`, [docs/approvals.md](docs/approvals.md)). The app keeps its session-only path and its approval texts.
