# Blueprints for Twilio

By the Bussetech Software Studio, led by [Chris Busse](https://www.linkedin.com/in/chrisbusse)

Blueprints for Twilio is a series of six small reference projects for developers building voice and text agents with Twilio Agent Connect, and Visitline, the working demo they were cut from. One blueprint connects Agent Connect to Cloudflare Workers. The other five each solve a problem that comes after the first call works, like serving many businesses from one deployment or asking a person to approve a change.

The six blueprints are in `blueprints/`, and Visitline, which puts all six patterns together, is the rest of this repository. To run Visitline on your own machine, start with [Set up](#set-up). To try one blueprint, open its directory under `blueprints/` and follow its README. [What a person has tested](docs/testing-status.md) lists every feature and how far it has been tested. The documentation site is at [blueprints.chrisbusse.com](https://blueprints.chrisbusse.com), with a short film. To pick up a blueprint with an AI coding tool, start at [Build with AI](https://blueprints.chrisbusse.com/build-with-ai/). [CHANGELOG.md](CHANGELOG.md) lists what each change added.

This project is independent and is not affiliated with or endorsed by Twilio, and Twilio didn't publish it. The source is open under the MIT license, in [LICENSE](LICENSE), at [github.com/busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio). Twilio, Twilio Agent Connect, Twilio Conversation Memory, Twilio Conversation Orchestrator, Twilio Conversation Intelligence, Conversation Relay, TwiML, Segment, and all related logos are trademarks of Twilio Inc. or its affiliates.

Visitline is a multi-tenant web app for scheduling property and casualty claims inspections, built on Cloudflare Workers and Supabase. Each tenant is a firm: an independent adjusting firm or a carrier's claims office. Every user belongs to a firm with a role.

Follow the numbered steps from the policyholder's call, and look for the dashed firm boundaries: each firm's Twilio resources and its rows stay apart.

![The whole working demo. A policyholder calls a firm's Twilio number. The Worker on Cloudflare Workers routes the call by the called number to a Durable Object, which talks with Twilio Conversation Relay, asks the model when a turn needs it, and writes to Supabase as the firm's agent account. Each firm's number, configuration, memory store, and rows sit inside a firm boundary, and texts are built and switched off.](docs/images/system.svg)

For Visitline, the repository holds the scheduling data model and the rules around it: claims, appointments, each firm's scheduling policy, proposals for changes outside that policy, handoffs to a person, and a receipt for each phone call and each text turn, priced from a versioned price list. It also has row-level security, an audit trail, a seed engine, a reset job, the firm console for staff, and the tests that check them.

It also has the automated scheduling assistant that answers policyholders by text message and by phone. The conversation core is in `src/agent/` ([docs/agent.md](docs/agent.md)). The SMS channel that connects it to the Twilio Agent Connect SDK is in `src/channels/sms/` ([docs/sms-channel.md](docs/sms-channel.md)), and the voice channel, which answers calls through Twilio Conversation Relay with one Durable Object per call, is in `src/channels/voice/` ([docs/voice-channel.md](docs/voice-channel.md)). Results from Twilio Conversation Intelligence arrive at `POST /intelligence-webhook`, handled in `src/channels/intelligence/`, and are stored for the firm whose channel handled the conversation. The SMS channel is built and tested automatically against fakes, and texts aren't switched on anywhere, since switching them on needs a carrier registration of your own. Each firm has an `agent` account, a normal auth user with one membership, and the assistant signs in as it, so it goes through the same permission checks as everyone else.

All data is synthetic. The four seed firms (Harbor Ridge Adjusting, Blue Heron Claims, Quillfen Mutual claims office, and Corrowind Independent Agents), every person and claim in them, and every phone number are fictional. Phone numbers fall in the 555-0100 to 555-0199 range, under area codes 291 to 294, which are held back from assignment. Postal codes start with 000, below the lowest ZIP Code in use, so none of them points at a real neighborhood.

## What a person has tested

A person has tested Visitline on real phone calls to one firm's number on a real Twilio account. On December 10, 2026, six calls were placed and five became conversations. On December 11, 2026, a person called twice more and answered one reminder call the app placed. On December 24, 2026, a person called three more times. The Twilio setup scripts ran on that account too. Everything else has run only in automated tests, against fakes of Twilio's services and a local database. That includes each blueprint as its own project, with one exception: on December 25, 2026, a person approved one request in the human approval blueprint with a real passkey. Texts are built and tested automatically, and they aren't switched on anywhere, because that needs a carrier registration of your own. The live demo is planned and isn't running, so the first release is this repository, its documentation site, and four of the blueprints, which also get repositories of their own. The outbound reminders and supervision loop blueprints are upcoming releases. Both patterns are already in Visitline, and the blueprints follow when they've been tried on a real account. [docs/testing-status.md](docs/testing-status.md) lists every feature and how far it has been tested.

## What's in the repo

| Path | Contents |
|---|---|
| `src/` | The Worker. `worker.ts` is the entry point, `index.tsx` is the app router (Hono with server-rendered JSX), `agent/` holds the conversation core, `channels/sms/` and `channels/voice/` hold the SMS and voice channels, `channels/intelligence/` holds the Conversation Intelligence webhook, `jobs/` holds the reset job, `seed/` holds the seed plan and engine, `domain/` holds pure rules and their TypeScript twins, `console/` holds the firm console, `views/` holds the cost report's reads, and `ui/` holds the pages outside the console. |
| `supabase/` | Local stack config and migrations, in order: schema, row-level security, audited functions, permissions. |
| `scripts/` | The seed command, the stack test runner, the dev server wrapper, the prose check, and the Twilio setup scripts. |
| `test/` | Unit tests by area. Suites that need a local Supabase stack are in `test/stack/`, and the test Workers that Miniflare runs are in `test/workerd/` and `test/channels/voice/`. |
| `spikes/` | Two local spikes that ran the Agent Connect SDK's SMS and voice channels in the Workers runtime |
| `blueprints/agent-connect-on-workers/` | The platform blueprint that answers a phone number's texts and calls with Agent Connect on Cloudflare Workers, holding each call in a Durable Object |
| `blueprints/multi-tenant-agent-connect/` | The pattern blueprint for one deployment serving two firms, with each firm's data and Twilio Conversation Memory kept apart |
| `blueprints/per-conversation-receipts/` | The pattern blueprint that gives each conversation a priced receipt and totals receipts into cost per outcome |
| `blueprints/human-approval-over-a2h/` | The pattern blueprint where a request outside policy becomes an A2H proposal that a supervisor decides with a passkey |
| `blueprints/outbound-reminders/` | The pattern blueprint where the assistant calls first, within consent and contact hours enforced in the database |
| `blueprints/supervision-loop/` | The pattern blueprint where an operator result raises a flag and a supervisor's ruling becomes a constraint in code |
| `blueprints/template/` | The starting directory for a new blueprint |
| `docs/` | The conversation core, the SMS and voice channels, receipts and costs, Twilio setup, approvals, the supervision loop, outbound reminders, misses, a guided tour, the local database, what a person has tested, and the blueprint review checklist |
| `site/` | The Blueprints for Twilio documentation site, a static Astro and Starlight site with its own `package.json`. [site/README.md](site/README.md) says how to build and preview it. `.github/workflows/pages.yml` deploys it with GitHub Pages, and runs only in `busse/blueprints-for-twilio`. |

## Set up

Get the code with `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio`. You need these installed:

- Node.js 24 (the version CI uses)
- Docker, running, and the [Supabase CLI](https://supabase.com/docs/guides/cli). On a Mac with Apple silicon, you can run the app without either (step 2).
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).

1. Check the tools, install dependencies, and create `.env` from `.env.example`. It keeps an existing `.env`. You fill in `.env` only to connect a Twilio account, and the app runs locally without it.

   ```sh
   make setup-environment
   ```

2. Start the local Supabase stack. It uses ports 54460–54469, so it can run next to other local stacks. This is your working database, the one you test with in the browser and by phone.

   ```sh
   supabase start
   ```

   On a Mac with Apple silicon, this command runs the same database without Docker. The automated stack suites still need Docker. [docs/local-database.md](docs/local-database.md#without-docker) explains the difference.

   ```sh
   make db-start-direct
   ```

3. Seed the baseline data. The first start already applied every migration, so the schema is in place. This also writes each firm's fictional agent account credentials to `.dev.vars`, which `wrangler dev` reads for the voice and text channels. The seed only adds what's missing, so you can run it again at any time without losing anything.

   ```sh
   make seed
   ```

   The seed prints each firm's demonstration persona, a policyholder with a plain fictional name, such as Avery Lindqvist at Harbor Ridge Adjusting. Once a firm's Twilio number is connected (below), call from that persona's number in a live demonstration. Its inspection is a few days out, has no proposal of any kind, and its adjuster has open times all week, so a request to move it gets a real answer.

4. Start the Worker locally. It reads the URL and anon key of the running stack, the Twilio values from `.env`, and the agent credentials from `.dev.vars`. Empty values in `.env` are left out, so they don't replace the defaults in `wrangler.toml`.

   ```sh
   make dev
   ```

5. Open http://localhost:8787 and sign in with a seeded account (below), or follow the [guided tour](docs/guided-tour.md). `make dev` sets `APP_ORIGIN` to that address, which passkey sign-off on the Approvals page needs, unless `.env` or the shell sets another.

To reach the Worker from Twilio, start a tunnel in a second terminal and pass its host to the Twilio setup. `make tunnel` needs [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and prints the host when the tunnel is up.

```sh
make tunnel
make setup-twilio DOMAIN=<host>
```

Use `make update-webhooks DOMAIN=<host>` in place of `make setup-twilio` when the tunnel restarts with a new host. [docs/twilio-setup.md](docs/twilio-setup.md) covers the whole Twilio side, including the webhook signing key that lets the app check webhooks without the account auth token.

### Run the scheduled jobs

`wrangler dev` never fires the Worker's cron, so nothing that a deployed Worker does every minute happens by itself under `make dev`. While `make dev` is running, run this in another terminal:

```sh
make run-jobs
```

It runs the sweep of stuck sends, proposal expiry and approval texts, and reminders once each, and prints each job's summary. `make dev` gives the Worker the local stack's service-role key for these jobs. It reads the key from the Supabase CLI at start, and never prints it or writes it to a file. Reminder calls stay off unless `.env` sets `OUTBOUND_CALLS_ENABLED=true`. With `DEMO_LINE` set to `true`, `make run-jobs` also runs the hosted demo's scheduled reset, which wipes every firm's data.

### Keep your local data

Your working database keeps its data from one day to the next. The automated stack suites never touch it, since they run against a separate test stack. After you pull changes, run these two commands. Neither deletes a row.

```sh
make migrate   # apply new migrations in place
make seed      # add whatever part of the seeded baseline is missing
```

To keep a setting that exists only on your machine, such as the phone number you call from on a seeded policyholder, copy `.local-overrides.example.json` to `.local-overrides.json` (git ignores it) and edit it. The seed and the demo reset apply it again after they run.

To go back to the seeded baseline on purpose, run `make demo-reset`. It deletes every firm's receipts, handoffs, proposals, and conversation records, so it asks first. [docs/local-database.md](docs/local-database.md) explains each command and what to do when a migration can't apply.

Sign in with any seeded account. Emails follow `<user-key>@<firm-slug>.example` and passwords follow `seed-<firm-slug>-<user-key>`, for example `milo@harbor-ridge.example` with `seed-harbor-ridge-milo` (a supervisor). The accounts are listed in `src/seed/scenario.ts`.

Agent accounts (`assistant@<firm-slug>.example`) can't sign in to the web app. The sign-in page refuses them, and a session cookie carrying an agent's token is treated as signed out. Locally they follow the same password rule, which `make seed` writes to `.dev.vars` for the voice and text channels. When the database is public, as on the hosted demo, each agent account gets a random password instead, set again on every seed and reset. `PUBLIC_DATABASE` is the switch, and it's on whenever `DEMO_LINE` is on unless you set it to `false` ([docs/local-database.md](docs/local-database.md), [docs/deploying.md](docs/deploying.md)).

The assistant can also start a conversation: a reminder call before an inspection, to policyholders who agreed to automated calls, inside fixed contact hours and outside the firm's quiet hours. It checks it's speaking with the policyholder before it says anything about the claim, then confirms or rebooks within policy. One real reminder call has been placed, on December 11, 2026. It confirmed the visit, but its opening went badly, and the fixes aren't yet tested by a person. Text reminders are built and tested automatically only. [docs/reminders.md](docs/reminders.md) has the flow, the rules, and where each is enforced.

Staff land on the firm console at `/console` when they sign in. It has eight pages, and the menu says what each one shows: Today, Approvals (human approval), Handoffs, Conversations (Agent Connect), Supervision (the supervision loop), Reminders (outbound reminders), Policies, and Ledger (per-conversation receipts). The box above the menu names the firm, one of four on the same deployment. [docs/guided-tour.md](docs/guided-tour.md) walks through them in five steps with the seeded data, and needs no phone and no Twilio account. [docs/firm-console.md](docs/firm-console.md) describes each page, where its figures come from, and who can do what.

## Data model

Every tenant-scoped table carries `firm_id`. Rows that point at other rows in the same firm use composite foreign keys on `(id, firm_id)`, so no row can reference a row in another firm.

| Table | What it holds |
|---|---|
| `firms` | The tenant, its kind (adjusting firm or carrier claims office), and its time zone |
| `offices` | A firm's offices. Every adjuster belongs to one. |
| `memberships` | A user's role in a firm (`admin`, `supervisor`, `adjuster`, `viewer`, or `agent`), office, and whether the membership is active |
| `territories` and `territory_adjusters` | Named areas an office covers, as lists of postal codes, and which adjusters cover each one |
| `policyholders` | Name, phone number, postal code, consent to automated messages with when and how it was recorded, and an optional preferred language. Policyholders have no login. |
| `claims` | Claim number, policyholder, line of business (property or auto), loss date, filing time, assigned adjuster, and status |
| `appointments` | Claim, adjuster, start and end time, kind (inspection or policy review), status, inspection deadline, and an optional contractor |
| `firm_policies` | One row per firm with the settings that decide what the agent may do alone |
| `proposals` | A change outside policy: the requested slot or cancellation, the rules it triggered, evidence, a recommendation, an expiry time, and the default outcome |
| `receipts` | One row for each phone call, and one for each text turn or exchange: channel, model, tokens (with the prompt cache's reads and writes), SMS segments each way, voice seconds, transcription seconds, characters Twilio Conversation Orchestrator ingested, Twilio Conversation Memory usage, Twilio Conversation Intelligence operator characters (never measured yet), latency and the turn's timing, tool calls, outcome, the agent account that recorded it, and the estimated cost in micro-dollars with its line-by-line breakdown, the price list version, and whether any usage was unmeasured |
| `receipt_signals` | Signals the assistant raised on a receipt that the Misses tab counts, such as a replaced reply or an unclear turn, each a name and a count. Readable by the firm's admins and supervisors. |
| `price_list_versions` and `price_lines` | The versioned list prices that price receipts, each with its source and the date it was read. Readable by every active member. |
| `handoffs` | A conversation the assistant passed to a person: policyholder, appointment and claim when known, topic, reason, a short note, channel, and status (open, claimed, or closed) with who claimed and closed it. For a caller or sender whose number no policyholder in the firm has, the handoff stores that number in place of a policyholder, with the reason `unknown_number`. The number is personal data. Every active member of the firm can read it, as with every handoff, and the app never logs it. |
| `conversation_states` | What the assistant carries between turns for one policyholder (turn count, unclear turns in a row, tokens used, and offered slots), with an expiry. Readable by the firm's admins and its agent. |
| `inbound_events` | Webhook events a channel took on, unique per firm, so a retried delivery does no second write. Readable by the firm's admins and its agent. |
| `channel_conversations` | Which Twilio conversation belongs to which firm, as the firm's own SMS and voice channels handled it: the conversation id, channel, policyholder when known, `CallSid` for a call, and when it was first and last seen. A conversation id belongs to one firm only. Readable by the firm's admins and its agent. |
| `intelligence_events` | Conversation Intelligence results for one of the firm's conversations: the rule or operator name, a sentiment label or score, a summary, and the payload capped in size, unique per firm and event. Readable by the firm's admins and supervisors. |
| `contractor_availability` | Weekly windows when each contractor on the firm's appointments can attend, by the contractor's number. Written by the service role, readable by every active member. |
| `supervision_flags`, `supervision_rulings`, `guidance_entries`, and `guidance_notes` | The supervision loop: flags raised from Conversation Intelligence operator results or by a person, rulings on them, the typed guidance a ruling publishes with every version, and staff notes about guidance. [docs/supervision.md](docs/supervision.md) lists who reads each. The agent reads guidance and never a flag, a ruling, or a note. |
| `audit_log` | One row per audited change, readable by the firm's admins |
| `job_runs` | A receipt for each seed and reset run, readable by the service role only |
| `approval_settings` | Whether a firm still allows the session-only decision path. No row means passkey sign-off. Written by the service role only. |
| `passkey_credentials` | Each person's passkeys: the credential id, public key, algorithm, signature counter, a name, and when it was removed, if it was. The owner reads their own, and the firm's admins read all of the firm's. |
| `passkey_challenges` and `passkey_verifier` | Single-use WebAuthn challenges, and the key the Worker shares with the database. No API role reads either. |
| `approval_text_settings` and `approval_texts` | Each person's number and choice for approval texts, readable only by its owner, and the texts prepared when a proposal is filed, readable by the service role only |
| `role_permissions` | Which role may perform which audited action. A CHECK limits the `agent` role to confirming, rescheduling, filing proposals, recording handoffs and its own receipts, keeping its conversation records, recording its firm's Twilio conversations, storing its firm's Conversation Intelligence results, recording supervision flags from them, recording an opt-out the channel code heard, and recording how a reminder call went, so it can never be given `proposals.decide`, `policies.update`, `handoffs.manage`, `supervision.rule`, `guidance.publish`, or `reminders.manage`. |
| `contact_consents` | Each policyholder's consent to automated contact, or opt-out, per channel, with when, how, and who recorded it. Readable by the firm's staff, and not by its agent. |
| `reminders` and `reminder_attempts` | The reminders the scheduler made, where each is, why it was refused or deferred, and each attempt with its outcome and `CallSid`. Readable by the firm's staff, and not by its agent. |

An exclusion constraint stops an adjuster's active appointments from overlapping. Two limits are fixed for every firm by CHECK constraints on `firm_policies`. Questions about coverage, claim value, liability, and payment always go to a person, and an expired proposal can never default to approval.

## Scheduling rules

`policy_check` decides whether a requested change is within the firm's policy and lists the rules it triggers. Business hours and weekends are read in the firm's time zone. The pure TypeScript twin is `checkPolicy` in `src/domain/policy.ts`, and the isolation suite compares the two on every active seeded appointment.

| Rule | When it triggers |
|---|---|
| `past_deadline` | The new end time is after the inspection deadline (the claim's filing time plus the firm's deadline in days) |
| `weekend` | The slot falls on a Saturday or Sunday and the firm doesn't allow weekends without approval |
| `outside_business_hours` | The slot starts before opening, ends after closing, or crosses midnight |
| `different_adjuster` | The adjuster changes and the firm doesn't allow that without approval |
| `out_of_territory` | The new adjuster covers no territory that holds the policyholder's postal code |
| `cancellation` | The request is a cancellation |

Every change goes through an audited database function that checks the caller's permission and writes an audit row in the same transaction.

| Function | What it does | Who may call it |
|---|---|---|
| `policyholder_create`, `claim_create` | Record a policyholder and a claim | Admins and supervisors |
| `appointment_book` | Book an appointment into an open slot | Admins, supervisors, and adjusters |
| `appointment_reschedule` | Move an appointment, only when `policy_check` says within policy and the slot is open | Admins, supervisors, adjusters, and the agent |
| `appointment_confirm` | Confirm an appointment | Admins, supervisors, adjusters, and the agent |
| `appointment_complete` | Mark an appointment completed | Admins, supervisors, and adjusters |
| `appointment_cancel` | Cancel directly. An adjuster or the agent is told to create a proposal instead. | Admins and supervisors |
| `proposal_create` | Record a change outside policy, with expiry and default outcome from the firm's policy | Admins, supervisors, adjusters, and the agent |
| `proposal_decide` | Approve or decline on the signed-in session. The person who filed the proposal can't decide it. Approval re-checks that a requested adjuster is still active, then applies the change in the same transaction. Refused with the hint `passkey_required` unless the service operator turned session sign-off on for the firm. | Admins and supervisors |
| `passkey_decision_begin`, `proposal_decide_signed` | Start a passkey decision with a single-use challenge, then decide with the Worker's attestation that the passkey checked out, recording which passkey signed and the verified assertion. A challenge value that isn't the sign-off's own is refused as `assertion_invalid` before the attestation is checked. | Admins and supervisors |
| `proposal_a2h_record` | What a proposal's A2H request and response are built from: the stored message id, the verified assertion, and the passkey's public key | Admins and supervisors |
| `passkey_registration_begin`, `passkey_registration_finish` | Add a passkey, within 30 minutes of a password sign-in | Admins and supervisors |
| `approval_text_setting_save` | Save your own number and choice for approval texts | Admins and supervisors |
| `proposals_expire_due` | Expire proposals past their expiry time and apply each default outcome. The cron runs it every minute on a deployed Worker, and `make run-jobs` runs it locally. | Service role |
| `passkey_verifier_key_set` | Store the key the Worker shares with the database for passkey sign-off | Service role |
| `passkey_credential_remove` | Remove a passkey, so it can never decide again | The passkey's owner, and admins of its firm |
| `proposal_decide_recorded` | Record a historical decision as the person who made it. The seed uses it, so it never turns session sign-off on. | Service role |
| `receipt_write` | Record a turn's usage and price it. The seed uses it. | Service role |
| `receipt_record` | Record the usage of the agent's own turn and price it. No caller can set the cost. | The agent |
| `receipt_cost` | Price a receipt's usage under a price list version, line by line | Any signed-in user |
| `cost_report` | Cost totals for one firm by outcome, per conversation, and per saved inspection, under row-level security | Admins and supervisors |
| `cost_report_all_firms` | The same totals across every firm. No page calls it. | Service role |
| `receipt_signals_record` | Record the signals on the agent's own recent receipt | The agent |
| `misses_read` | The firm's misses by kind and by day for a date range, with their conversations and handoffs | Admins and supervisors |
| `handoff_record` | Record a handoff to a person about a policyholder | The agent |
| `handoff_record_unmatched` | Record a handoff for a number that isn't a policyholder's in the firm, at most once per number per firm per 24 hours | The agent |
| `handoff_claim`, `handoff_close` | Take an open handoff, or close one | Admins, supervisors, and adjusters |
| `conversation_state_load`, `conversation_state_save` | Read and store the state carried between turns | The agent |
| `inbound_event_claim`, `inbound_event_complete` | Claim a webhook event before any work, and mark it done | The agent |
| `channel_conversation_record` | Record that the firm's channel handled a Twilio conversation. A conversation already recorded for another firm is refused. | The agent |
| `intelligence_event_record` | Store a Conversation Intelligence result for one of the firm's own conversations, once per event | The agent |
| `supervision_flag_record` | Record a flag a fixed rule raised from an operator result, once per event and rule | The agent |
| `supervision_flag_raise` | Raise a flag about a policyholder's conversation by hand | Admins, supervisors, and adjusters |
| `supervision_rule`, `supervision_rule_if_unchanged`, `guidance_withdraw` | Rule on a flag, optionally publishing typed guidance, and withdraw guidance. The person who raised a flag by hand can't rule on it. | Admins and supervisors |
| `firm_policy_update` | Change the firm's settings, within the fixed limits | Admins |
| `contact_consent_record`, `contact_opt_out_record`, `reminder_cancel` | Record a consent with how it was given, record an opt-out, or cancel a waiting reminder | Admins, supervisors, and adjusters |
| `contact_opt_out_by_phone` | Record an opt-out the channel code heard (STOP by text, or "stop calling me") | The agent |
| `reminder_call_answered`, `reminder_call_outcome`, `receipt_direction_record` | Tie a reminder call to its attempt, record how it went once, and mark its receipt outbound | The agent |
| `reminder_visit` | The visit a reminder call is about, only after that call recorded that the policyholder confirmed who they are | The agent |
| `reminders_schedule`, `reminders_release`, `reminder_attempt_placing`, `reminder_attempt_placed`, `reminder_attempt_failed` | Make reminders, release the due ones that every rule allows, mark each send as started, and record each placement. The cron runs them. | Service role |
| `sends_sweep_stuck` | Put a reminder or approval text a run left in `sending` back to waiting if its send never started, or close it as failed if it may have gone out. The cron runs it. | Service role |
| `appointment_changes` | Who or what changed the given visits in the last 14 days, without the audit row's detail | Admins, supervisors, adjusters, and viewers |
| `office_save`, `territory_save`, `territory_coverage_set`, `membership_update` | Change offices, territories, coverage, and people's roles, offices, and access, keeping one active admin | Admins |
| `firm_reminder_settings_update` | Change the firm's reminder settings, within the fixed limits | Admins |
| `firm_daily_visits_update` | Change the visits per adjuster per day, from 1 to 12 | Admins |

A row in another firm reads as missing, with the same error as a row that doesn't exist. The functions use distinct error codes so the app can tell refusals apart.

| Code | Meaning |
|---|---|
| `P0002` | The row is missing or belongs to another firm |
| `42501` | The caller lacks the permission. The hint `own_proposal` marks a decision by the proposal's own filer. |
| `P0001` | The change breaks another rule, such as an illegal status change |
| `VL001` | The change is outside the firm's policy and needs approval |
| `VL002` | The adjuster already has an appointment in that slot |
| `VL003` | The proposal was already decided or has expired |
| `VL004` | The Twilio conversation is already recorded for another firm |
| `23514` | A fixed limit was asked to change |
| `VL005` | The passkey challenge is missing, already used, or expired |
| `VL006` | The passkey's signature counter didn't move forward |
| `55000` | Passkey sign-off isn't set up: the database has no verifier key |
| `VL007` | Too many passkey sign-offs were started and not finished |
| `VL008` | The supervision flag already has that ruling in force |
| `VL009` | The reminder can no longer change, or isn't being placed on that call |
| `VL010` | The agent asked for a slot that breaks the firm's published guidance |
| `VL013` | The change would leave the firm with no active admin |
| `VL017` | The ruling in force on the flag isn't the one the person saw |

## Run the tests

Unit tests and type checks need no database. `npm test` also bundles test Workers with Wrangler and runs the SMS and voice channels in the Workers runtime under Miniflare, with every Twilio call answered by a fake inside the Worker.

```sh
npm run typecheck
npm test
```

The stack suites run against a separate local stack, the test stack (`supabase/test-stack`, ports 54510–54519), so they never change your working database. This command starts the test stack if it's down, resets it, seeds it, and runs every stack suite in the order of the table below, which is the order `scripts/run-stack-tests.sh` runs them. Each suite checks a marker that only the test stack's database carries, and refuses to run without it.

| Suite | What it checks |
|---|---|
| Isolation | Every role in every firm, the agent included, reads exactly its own firm's rows in every table, Twilio conversations and Conversation Intelligence results included, and every active member reads the whole price list. Anonymous and deactivated users read nothing. Every table has row-level security, no API role holds a direct table write, viewers can't write, adjusters and the agent can't decide proposals, the agent can't claim handoffs, nobody can act on another firm's handoffs, receipts, state, or events, and the permission and policy twins match the database. |
| Routes | Rendered pages, the handoffs and Conversation Intelligence pages included, hold no other firm's names, claim numbers, phone numbers, summaries, or ids, controls follow the role, and agent accounts can't sign in. |
| Console | Every seeded person signs in and lands on the firm console, gets each page or its refusal with only the firm's own rows, and sees only the controls the role may use. Hidden actions posted anyway are refused by the database, the agent account can't sign in, and in Harbor Ridge a filer can't decide their own proposal, a supervisor approves one, an admin changes a setting but can't remove a person-only topic, and an adjuster claims and closes a handoff. |
| Costs | The price list, the cost function, and the saved-inspection rule match their TypeScript twins, every stored receipt's cost matches the cost function, each firm's report matches its twin and holds only that firm, viewers, adjusters, and the agent can't read it, the agent can't set its own cost, and the operator's total is service-role only |
| Writes | Each lifecycle rule and its refusals, through the Worker where there's a page and through the database functions otherwise, including handoffs (for a number that isn't on file too), agent receipts, conversation state, inbound events, Twilio conversations, and Conversation Intelligence results |
| Agent | The conversation core through the Supabase port as Harbor Ridge's agent account: confirm, reschedule, proposal, a stored handoff, and a model aiming at another firm |
| SMS | The real Worker under Miniflare against the stack: signed webhooks for Harbor Ridge, a confirm, a reschedule, a proposal, a handoff, receipts, a duplicate delivery, the conversation recorded for the firm, a sender who isn't on file, and other firms' rows unchanged |
| Voice | The real Worker and its call object under Miniflare against the stack: calls to Harbor Ridge greeted with the firm's name, a confirm with one priced voice receipt, a text and then a call sharing the conversation state, a handoff, a caller who isn't a policyholder (recorded as a handoff with the number), the call's conversation recorded for the firm, and other firms' rows, counts, and audit rows unchanged |
| Approvals | Viewers and adjusters can't add a deciding passkey, a supervisor adds one and approves through the app with the passkey recorded, the database refuses the session path by default and any decision without a valid attestation, a spent challenge, a counter that went backwards, and another firm's passkey or challenge, the scheduled handler expires a proposal and the policyholder's next record says so, and filing a proposal prepares an approval text that a fake sender sends |
| Alternative time | A supervisor approves a different open time with a passkey, and the record keeps the requested and approved times, who decided, and the passkey. The database refuses a forged attestation, a swapped time, a replay, a time that breaks a fixed limit, an inactive adjuster, another firm, a viewer, and an adjuster, and Today shows each adjuster's load. |
| Supervision | The same conversation twice as Harbor Ridge's agent: a flag recorded from operator results, a supervisor's ruling that publishes contractor guidance, and the second conversation offering and booking only times the contractor can attend. Also that another firm sees and feels none of it, that viewers, adjusters, the agent, and another firm can't rule or publish, that a flag's raiser can't rule on it, that a later ruling supersedes and withdraws, and that withdrawn guidance stops applying |
| Reminders | No reminder is released without consent, after an opt-out, in quiet hours, outside the fixed contact hours whatever the firm's quiet hours, or while a change waits for a supervisor, the database's contact window matches its TypeScript twin, one firm never reads, cancels, or records another's reminders, two job runs place each reminder once, a call's outcome is recorded once, and the Reminders page records a consent |
| Firm records | The guidance backstop for the agent, who changed each visit, each firm's own misses, the firm setup limits and the last admin, and that the functions of features removed from the app are gone |
| Public database | With the switch on, agent accounts get random passwords that change on every run, published agent passwords are refused, a reset keeps the password the Worker holds, and the firm row cap stops one firm's writes without touching another's. |
| Reset | The reset job restores the exact baseline through its dispatch route and its scheduled handler. |

```sh
npm run test:stack
```

Every run starts from a fresh test database, so you can run it as often as you like. `make test-db-stop` stops the test stack when you're done.

## Compare models

`npm run evaluate` replays scripted conversations through the conversation core with a model you name and reports pass rate, timing, and cost. It never runs in CI. `npm run evaluate -- --model dry` needs no key and no network. [docs/model-evaluation.md](docs/model-evaluation.md) explains the rest, including that any other model receives the synthetic conversations.

## Check prose

```sh
npm run check:prose
```

This looks for a short list of writing habits, such as contrast slogans, in the repo's Markdown files and prints each match with its file, line, and check name. A match needs a human look and isn't automatically wrong, so the command exits 0. Add `-- --strict` to exit 1 on any match.

## Blueprints

A blueprint is a small reference project with one scenario and one write-up, for developers who use Twilio Agent Connect. Three include its SDK: Workers, multi-tenant, and outbound reminders. The other three are patterns you call from your own agent. Each blueprint is cut from working code in this repo and trimmed to one scenario. A workflow can copy each one to its own repository, and it's switched off until those repositories exist ([docs/publishing.md](docs/publishing.md)). All six are in `blueprints/`. Four are in the first release, and two follow when they've been tried on a real Twilio account:

| Blueprint | Release | Type | What its test proves |
|---|---|---|---|
| `blueprints/agent-connect-on-workers/` | First | Platform | A text message and a phone call are both answered by Agent Connect on Cloudflare Workers, with the call's Twilio Conversation Relay socket held in a Durable Object. |
| `blueprints/multi-tenant-agent-connect/` | First | Pattern | One deployment serves two firms, and no firm can read another's data or Twilio Conversation Memory, checked at the database, the route, and the memory port. |
| `blueprints/outbound-reminders/` | Upcoming | Pattern | No reminder is released without consent, after an opt-out, in quiet hours, or outside fixed contact hours, two runs at once send each reminder once, and a call checks identity in code before it says anything about the visit. |
| `blueprints/per-conversation-receipts/` | First | Pattern | Recorded conversations' receipts add up to a known total to the micro-dollar, a missing figure marks a receipt partial, and a new price list version changes the estimate without rewriting a receipt. |
| `blueprints/supervision-loop/` | Upcoming | Pattern | The same conversation books a different, correct time after a supervisor's ruling publishes guidance, because the tools and the database enforce it, and attacks in a message, an operator result, or a staff note change nothing. |
| `blueprints/human-approval-over-a2h/` | First | Pattern | The database refuses a decision without a verified passkey assertion, a challenge is single use and bound to one proposal, decision, person, and business, the filer can't decide, and a proposal past its deadline takes its default. |

None has run on a real Twilio account as its own project. Each has run in its own automated tests, against fakes, a local database, or both. A person has tested one part of one: on December 25, 2026, they approved a request in the human approval blueprint with a real passkey. For five of them, an automated agent followed the README in a fresh copy, on the local path, with the Docker images already downloaded where the blueprint uses Docker. No person has followed a README that way ([docs/testing-status.md](docs/testing-status.md)).

A seventh, a bounded learning loop, is planned and has no directory yet. Its first slice is built into Visitline: the firm console's Misses page, which shows admins and supervisors where the assistant didn't understand a caller or a texter ([docs/misses.md](docs/misses.md)).

- Start a new blueprint by copying `blueprints/template/` into a new repository. Its README marks each section to fill in, and `make setup`, `make test`, and `make check` work as shipped.
- Review a blueprint against `docs/blueprint-checklist.md` before marking it done.

CI copies the template and each blueprint to an empty directory and runs its `make` targets there. The multi-tenant, outbound reminders, supervision loop, and human approval jobs each start that blueprint's own Supabase stack first, on its own ports. `test/blueprint-template.test.ts` checks that the template keeps its required files, sections, and notice.

### Versions

Each blueprint has its own version, in its `package.json`. Its `CHANGELOG.md` says what changed and what you need to do, and each version has a tag, such as `outbound-reminders-v0.2.0`.

| Blueprint | Version |
|---|---|
| [outbound-reminders](blueprints/outbound-reminders/CHANGELOG.md) | 0.3.0 |
| [per-conversation-receipts](blueprints/per-conversation-receipts/CHANGELOG.md) | 0.3.0 |
| [human-approval-over-a2h](blueprints/human-approval-over-a2h/CHANGELOG.md) | 0.2.0 |
| [multi-tenant-agent-connect](blueprints/multi-tenant-agent-connect/CHANGELOG.md) | 0.3.0 |
| [supervision-loop](blueprints/supervision-loop/CHANGELOG.md) | 0.4.0 |
| [agent-connect-on-workers](blueprints/agent-connect-on-workers/CHANGELOG.md) | 0.1.0 |

[Versions and updates](https://blueprints.chrisbusse.com/versions/) says what the numbers mean and how to update a copy. [CONTRIBUTING.md](CONTRIBUTING.md) says how to release one.

## What isn't set up

To try the assistant on a phone, follow the caller script in [docs/call-script.md](docs/call-script.md). The assistant is a demonstration that handles a set of scheduling requests, and callers should follow the script.

[What a person has tested](docs/testing-status.md) separates what a person has tried on a real phone from what only automated tests cover. No text message has reached a real phone, because the project isn't registered for carrier messaging. Texts are built and tested automatically, aren't switched on anywhere, the planned live demo included, and are left to you to switch on with your own carrier registration.

- The live demo is planned and isn't running. A deploy workflow for it, `.github/workflows/deploy.yml`, runs only when a person starts it and the repository variable `DEPLOY_ENABLED` is `true`, and it hasn't run yet ([docs/deploying.md](docs/deploying.md)). `wrangler.toml` has no routes, custom domains, or account id.
- One cron is registered, every minute on a deployed Worker, for the approvals job and the reminders job: the first runs `proposals_expire_due` and sends prepared approval texts, and the second schedules and releases reminders. Both need the `SUPABASE_SERVICE_ROLE_KEY` secret. Reminder calls are off unless `OUTBOUND_CALLS_ENABLED` is `true`, and no text sender is wired. The reset job has a scheduled handler too, but no cron is registered for it. Under `make dev` no scheduled job runs by itself, so run them with `make run-jobs` (see [Run the scheduled jobs](#run-the-scheduled-jobs)).
- The on-demand reset route (`POST /jobs/reset`) answers 404 until a `RESET_DISPATCH_TOKEN` secret is set.
- Passkey sign-off needs a `PASSKEY_VERIFIER_KEY` secret on the Worker with the same value in the database, and `APP_ORIGIN` set to the app's public address. `npm run seed` sets the key locally, and `make dev` sets `APP_ORIGIN` to `http://localhost:8787` unless something else sets it. A tunnel or a deployed Worker needs it set as [docs/approvals.md](docs/approvals.md) shows. Without either, the Approvals page says passkey sign-off isn't set up and nothing can be decided there. [docs/approvals.md](docs/approvals.md) explains the key and the setting that turns the older session-only decisions back on.
- No text sender is wired for approval texts or text reminders. Approval texts are prepared in the database when a proposal is filed and stay there. Both have been tested automatically against a fake sender only, and no person has received one. To switch them on, connect a sender and register for carrier messaging ([docs/approvals.md](docs/approvals.md), [docs/reminders.md](docs/reminders.md)).
- A person hasn't yet approved a proposal with a passkey on a phone. A headless Chrome with a virtual authenticator has.
- The SMS channel has run against fakes only. The voice channel has run five conversations on six real calls on December 10, 2026, one on the rule-based stand-in model and four on Claude Haiku 5.5, and on December 11, 2026, two more calls from a person and one reminder call the app placed ([docs/reminders.md](docs/reminders.md)). On December 24, 2026, a person placed three more. [docs/sms-channel.md](docs/sms-channel.md) and [docs/voice-channel.md](docs/voice-channel.md) list what a real account has confirmed and what it still has to confirm.
- Real Conversation Intelligence results arrived on December 11, 2026: end-of-conversation summaries, and once the three supervision operators' results. The payload's shape isn't documented, so the webhook stores only the fields it finds well formed and logs the shape of every body it gets. The supervision loop's three custom operators were created on the real account on December 11, 2026, set to run when a conversation ends, and their first results arrived after a reminder call that afternoon. They correctly raised no flag, and a flag from a real result hasn't been shown. [docs/twilio-setup.md](docs/twilio-setup.md) lists what's unconfirmed.
- Adding a person to a firm, and a firm itself, are set up by the service role. Offices, territories, and people's roles change through audited database functions, with no page for them. Admins change the firm's settings, the visits per adjuster per day included, on the console's Policies page.

Cost estimates are at list prices and leave out what the channels can't measure yet, chiefly Conversation Intelligence language operators and Conversation Memory generation, so every receipt is marked as having partial usage. On a real account on December 10, 2026, receipts for the first four conversations said $0.08 to $0.16 each while the real cost averaged about $0.73, mostly because a Conversation Intelligence rule ran a sentiment operator on every message. At about 9:45pm that day the usage records showed $2.92 for the day, of which Conversation Intelligence was $2.36 (81%). Setup no longer creates that rule unless you ask for it. `make usage-report FROM=<date> TO=<date>` compares an account's usage records with the receipts for the same days. [docs/receipts-and-costs.md](docs/receipts-and-costs.md) lists every figure that isn't measured and every cost the price list doesn't cover.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) says how a change is made, checked, and released. Report a problem or propose a change in the [issue tracker](https://github.com/busse/blueprints-for-twilio/issues). Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md), the Contributor Covenant 2.1, and conduct problems are reported in the issue tracker too. Report a security problem privately, as [SECURITY.md](SECURITY.md) says. Each blueprint's `CONTRIBUTING.md` says how to propose a change to that blueprint, and `npm run check:prose` reports wording to look at again in any change that adds prose.

## License

The source is released under the MIT license, in [LICENSE](LICENSE). Each blueprint directory carries its own copy, so a blueprint copied out on its own keeps it. [PROVENANCE.md](PROVENANCE.md) lists the files and patterns this project was adapted from and their licenses.
