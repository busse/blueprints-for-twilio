# Architecture

This page shows how a Twilio Conversation Intelligence result becomes a flag, how a supervisor's ruling becomes guidance, and where each rule is enforced. The [README](../README.md) has the overview, and the [write-up](../WRITEUP.md) explains each decision.

This project is independent and is not affiliated with or endorsed by Twilio.

## Components

| Component | File | What it does |
|---|---|---|
| Worker | `src/worker.ts` | Answers `POST /intelligence-webhook`, hands every other request to the supervisor's pages, and finds the firm by asking each firm's agent session |
| Webhook | `src/intelligence-webhook.ts` | Checks the method, the size, and the signature, answers 200, then reads the results and records flags |
| Signature check | `src/signature.ts` | Checks `X-Twilio-Signature` with the shared signing key or the auth token, and the body's hash |
| Operators and reader | `src/operators.ts` | The two operator definitions, and the strict reader for their results |
| Fixed rule | `src/flags.ts` | Decides which results raise a flag, and its severity |
| Guidance | `src/guidance.ts` | The guidance kind, its typed parameters, the slot guard, and the prompt sentence |
| Turn | `src/turn.ts` | The prompt, the two tools, the executor that holds the hard rules, and the reply |
| Open slots | `src/slots.ts` | Candidate times on weekdays in business hours, and wall-clock time in a firm's time zone |
| Database calls | `src/database.ts` | Sign-in with the firm checked, the agent's port, flag recording, and the supervisor's ruling |
| Supervisor's pages | `src/app.ts`, `src/pages.ts`, `src/guidance-words.ts`, `src/visit.ts`, `src/ruling-form.ts`, `src/session.ts`, `src/styles.ts` | Sign-in, the list of flags and guidance, a flag's page with what's true of the visit now, and the ruling form |
| Database | `supabase/migrations/` | Eleven tables, row-level security on each, and the functions every write goes through |

## The loop

```mermaid
sequenceDiagram
    participant Policyholder
    participant Turn as Turn (platform channel)
    participant Database as Supabase
    participant Intelligence as Conversation Intelligence
    participant Worker
    participant Supervisor
    Policyholder->>Turn: Can we move the inspection?
    Turn->>Database: Read active guidance (none), as the firm's agent
    Turn->>Database: appointment_reschedule to the first open time
    Database-->>Turn: Booked, a morning
    Intelligence->>Worker: Operator results, signed
    Worker->>Database: Which firm holds this conversation?
    Worker->>Database: supervision_flag_record (fixed rule fired)
    Supervisor->>Worker: Opens the flag, rules it a problem, contractor_availability for inspections
    Worker->>Database: supervision_rule_if_unchanged, as the supervisor
    Policyholder->>Turn: Can we move the inspection?
    Turn->>Database: Read active guidance and the contractor's windows
    Turn->>Turn: Offer only slots that fit
    Turn->>Database: appointment_reschedule, checked against guidance again
    Database-->>Turn: Booked, an afternoon
```

## Where each rule is enforced

| Rule | Where | Proven by |
|---|---|---|
| A flag comes from the fixed rule only | `flagsFromResults` in `src/flags.ts`. The agent's only flag write is `supervision_flag_record`. | `test/units.test.ts`, and the first claim test |
| An operator result is read only with exactly the schema's keys and allowed values | `readSupervisionResults` in `src/operators.ts` | `test/units.test.ts`, and the operator-result attacks in `test/claim.test.ts` |
| Guidance is a kind with typed parameters | The `guidance_entries_parameters_valid` CHECK, and `readGuidanceParameters` | `test/database.test.ts` |
| A slot that breaks guidance is never offered or booked by the assistant | The guard in `src/guidance.ts`, in the open-slot search, after it, and before every reschedule in `src/turn.ts` | `test/claim.test.ts` |
| A slot that breaks guidance is never booked by anyone | `guidance_allows_slot`, called by `appointment_reschedule` | The database case in `test/claim.test.ts` |
| An appointment never moves to a time that has passed | `appointment_reschedule`, whoever calls it | `test/database.test.ts` |
| A refused pick books nothing else in that turn, and the model doesn't write the reply | The executor and the turn in `src/turn.ts` | `test/refused-picks.test.ts`, `test/database.test.ts` |
| A time listed in a turn is booked in that turn only when the policyholder was shown it before, or their message names its day and clock time in a plain way to ask that code knows | The executor in `src/turn.ts`, with `src/requested-time.ts` | `test/refused-picks.test.ts`, `test/requested-time.test.ts`, `test/database.test.ts` |
| A shown time is booked only when the whole message is a plain choice of it, or a plain request for it | The executor in `src/turn.ts`, with `src/requested-time.ts` | `test/refused-picks.test.ts`, `test/requested-time.test.ts` |
| The assistant books only with two hours' notice | The open-slot search in `src/slots.ts`, and before every reschedule in `src/turn.ts` | `test/database.test.ts` |
| Only supervisors rule, publish, and withdraw | `require_role` in each function | `test/database.test.ts` |
| Only a firm's own supervisor sees its flags and guidance on the pages | The read policies, with the supervisor's own token, and `src/session.ts` | `test/pages.test.ts` |
| Guidance stays in force while any ruling in force asks for it, and withdrawing it ends it for all of them | `supervision_rule` and `guidance_withdraw`, one at a time in a firm | `test/guidance-kept.test.ts`, `test/guidance-repair.test.ts` |
| A ruling never replaces one its author didn't see | `supervision_rule_if_unchanged` | `test/pages.test.ts` |
| The page says what's true of the flagged visit now | `src/visit.ts`, from the stored appointment | `test/pages.test.ts` |
| A form from another site changes nothing | `isSameOrigin` in `src/session.ts` | `test/pages.test.ts` |
| The agent never reads a flag, a ruling, or a staff note | The read policies | `test/database.test.ts`, and the staff-note attacks in `test/claim.test.ts` |
| One firm's flags and guidance stay in that firm | Row-level security, composite foreign keys, and `is_firm_member` lookups that read another firm's row as missing | The other-firm case in `test/claim.test.ts`, and `test/database.test.ts` |

## How it plugs into a platform blueprint

The turn takes a `SchedulingPort` and a `LanguageModel` and nothing else. In the [Twilio Agent Connect on Cloudflare Workers](../../agent-connect-on-workers/) platform blueprint, the SMS channel's `onMessageReady` and the voice channel's call object would each:

1. Sign in as the firm's agent with `signIn` (once per isolate) and build a port with `createAgentPort(session, senderPhone)`.
2. Call `recordConversation` with the conversation id Agent Connect gives the message, once per conversation.
3. Call `handleTurn` with the message, keep `nextState` with the conversation, and send `reply`.

The local path does the same in `scripts/converse.ts`, in Node.js, with the rule-based stand-in for the model.

## The local path

`make dev` runs `src/worker.ts` with `fakes/wrangler.toml`, which holds the fictional signing key and the local agent accounts. `make operator-results` plays Twilio: it builds both operators' results from what the last conversation really did, signs them with `node:crypto` the way Twilio signs a webhook, and posts them. The supervisor's pages are at http://localhost:8794, and `make flags`, `make rule`, and `make withdraw` play the supervisor in the terminal with the same account. Nothing leaves the machine.
