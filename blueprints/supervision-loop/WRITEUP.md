# Let a supervisor's ruling change what an assistant may do

An automated assistant makes the same mistake in every conversation until someone fixes it, and the usual fix is someone editing its prompt. That's slow, it needs an engineer, and a model can ignore its prompt. A business wants something else: a supervisor sees what went wrong, says how it should go next time, and the next conversation goes that way.

This project is independent and is not affiliated with or endorsed by Twilio.

We built that loop for two fictional claims firms, Quarrystone Adjusting and Cobalt Fen Claims. Twilio Conversation Intelligence runs two custom language operators when a conversation ends. An operator is a prompt Conversation Intelligence runs over a finished conversation, returning a result in a schema you set. We create ours with the Conversation Intelligence v3 API, which belongs to the current [Conversation Intelligence](https://www.twilio.com/docs/conversations/intelligence) documentation, and not to the older generation Twilio now calls [Conversation Intelligence (classic)](https://www.twilio.com/docs/conversation-intelligence-classic). We read both pages on December 11, 2026. A fixed rule in code turns their results into a flag. A supervisor rules on the flag, and the ruling can publish guidance that the assistant's tools and its database enforce in every later conversation. The code was cut from Visitline, the working demo that schedules claims inspections for four fictional firms, and trimmed to one mistake and one fix.

## What we built

Donna Keller's roof inspection needs her roofer, Fernwhistle Roofing, who works weekday afternoons only. She texts Quarrystone to move it, and the assistant books the first open time, a morning. The operators report that the assistant moved the visit without confirming the contractor could attend, and the rule raises a high-severity flag. Gail Potter, a supervisor, rules that it was a problem and publishes "Offer only times in the contractor's hours" for inspections. Donna sends the same two messages again and gets only afternoon times. Her first booking moves only because she writes again. The ruling doesn't touch it.

At the end, you'll have:

- A Worker on your machine (`make dev`) that takes signed operator results and records flags
- Pages where a supervisor signs in, reads a flag, rules on it, and picks guidance
- A local Supabase stack where flags, rulings, and guidance live under row-level security
- Commands that play the policyholder, Twilio, and the supervisor, so you can run the whole loop with no account
- Tests that prove the claim against a real Postgres, with a model that obeys attacks

## How the pieces connect

1. A policyholder's conversation runs through the platform blueprint's channel, which calls `handleTurn` in `src/turn.ts`. The turn reads the firm's active guidance first, through the firm's agent session.
2. The channel records the conversation id for the firm in `channel_conversations`.
3. When the conversation ends, Conversation Intelligence runs the "Supervision review" rule, which runs both operators and posts their results to `POST /intelligence-webhook`.
4. The Worker checks the signature, answers 200, and finds the firm by asking each firm's agent session whether it holds the conversation.
5. The strict reader keeps results with exactly the schema's keys and allowed values. The fixed rule decides whether they raise a flag, and the Worker records it through `supervision_flag_record`.
6. A supervisor reads the flag on the Worker's pages and rules on it. The page calls `supervision_rule_if_unchanged`, which refuses a ruling based on an outdated page and leaves the rest to `supervision_rule`. A ruling of a problem can publish one guidance kind with typed parameters, and an optional note for staff.
7. The ruling doesn't change the flagged visit. The page says whether it's still booked at a time that doesn't fit, so someone can contact the customer.
8. From the next turn on, the open-slot search offers only slots that fit the guidance, the reschedule tool refuses one that doesn't, and `appointment_reschedule` refuses it again in the database.

In the architecture picture, the guidance is read in two places: by the turn, and again by appointment_reschedule.

![The turn guards the assistant's tools and books through appointment_reschedule. When a conversation ends, Twilio Conversation Intelligence posts operator results to the Worker's webhook, which records a flag. A supervisor rules, the ruling publishes typed guidance, and the turn and appointment_reschedule both read it.](docs/architecture.svg)

Read the loop clockwise from the top. Only step 4 is a person, and nothing a person types reaches the model.

![Six steps around a loop: a conversation books the first open time, Twilio Conversation Intelligence runs two operators at the end, a fixed rule raises a flag, a supervisor rules, typed guidance is published, and the next conversation offers only times the guidance allows.](docs/loop.svg)

[docs/architecture.md](docs/architecture.md) draws the loop as a sequence and lists where each rule is enforced.

This pattern was shown on Cloudflare Workers and Supabase: the webhook runs in a Worker, and flags, rulings, guidance, and appointments live in Supabase. It hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints. The turn, the guard, the reader, and the rule are plain TypeScript with no platform dependency, so moving it means a new webhook host and a Postgres with the same functions, and nobody has tried that.

## The pattern in 232 lines

Read these in order. They're the whole loop: an operator's result read strictly, a flag raised by a fixed rule, a ruling that publishes typed guidance, and that guidance enforced at the tools and again in the database.

| Order | File | Lines | What it holds |
|---|---|---|---|
| 1 | `src/operators.ts` | 133–151, 161–196 | The strict reader: `readValue` and `readSupervisionResults` keep a result only with exactly the schema's keys and allowed values |
| 2 | `src/flags.ts` | 25–51 | The fixed rule, `flagsFromResults`, that decides which results raise a flag and its severity |
| 3 | `src/intelligence-webhook.ts` | 92–107 | Where the webhook runs the reader and the rule and records each flag for the firm |
| 4 | `supabase/migrations/20261229190001_keep_guidance_still_asked_for.sql` | 47–55, 81–91, 95, 119–132 | `supervision_rule`, as this migration restates it: a supervisor's ruling, and the typed guidance it publishes as a new version |
| 5 | `supabase/migrations/20261212300002_supervision.sql` | 78–91, 120 | `guidance_parameters_valid` and the CHECK that refuses any other parameters, whoever writes |
| 6 | `src/guidance.ts` | 38–44, 51–60, 73–85 | `readGuidanceParameters`, `fitsWindows`, and `slotGuardFor`, the guard the tools use |
| 7 | `src/turn.ts` | 187–195, 235–244, 256–260 | The executor applying the guard to the open-slot search and to every reschedule, and the turn building the guard from active guidance |
| 8 | `supabase/migrations/20261212300004_functions.sql` | 46–71 | `guidance_allows_slot`: whether a time fits the firm's active guidance |
| 9 | `supabase/migrations/20261229140001_refuse_past_times.sql` | 38–41 | Where `appointment_reschedule`, as this migration restates it, calls it to refuse a time with `VL010` |

That's 232 lines. Everything else is scaffolding: the signature check (`src/signature.ts`), the Worker's routing and firm lookup (`src/worker.ts`, `src/database.ts`), the operator definitions and the open-slot search (`src/slots.ts`), the prompt text and the model interface, the schema, row-level security, and seed in `supabase/`, the fakes, the scripts, and the tests. Row-level security keeps each firm's flags and guidance apart, and the claim relies on it, but it's the same firm isolation any Supabase app needs, so it isn't counted here.

The supervisor's pages are scaffolding too: `src/app.ts`, `src/pages.ts`, `src/guidance-words.ts`, `src/visit.ts`, `src/ruling-form.ts`, `src/session.ts`, and `src/styles.ts`. They call the pattern and none of it lives in them.

## Design decisions

### We raise flags with a fixed rule in code

A flag is a decision waiting for a person, so what raises one matters. `src/flags.ts` has one rule: when the "Availability before rebooking" operator says the assistant moved the appointment and didn't confirm the third party's availability, raise a flag. It's high severity when the "Third-party availability" operator says the third party was a contractor, and medium otherwise. Which operator, which values, and which severity are constants.

The alternative was to give a model the transcript and the operators' output and let it decide what deserves a supervisor's time. We didn't choose it because the decision to flag would then depend on text, and the text is the part of the conversation a policyholder controls.

The tradeoff is reach. The rule finds only the mistake it was written for. A new kind of mistake needs a new operator, a new rule, and a test, and until then nobody hears about it unless a person raises it.

### Every operator result is an enum or a boolean, read strictly

Each operator outputs JSON whose fields are an enum or a boolean, never free text. `readSupervisionResults` in `src/operators.ts` reads a result only when its operator is one of ours by display name, its `outputFormat` is JSON, and its result object has exactly the schema's keys with allowed values. Anything else that names one of our operators is dropped and logged with a reason and its key paths and types, never a value. Two results for one operator in one delivery are both dropped.

The alternative was an operator that writes a sentence, such as a reason for its answer, and a reader that keeps what it understands. We didn't choose it because a sentence from an operator would reach a flag, then a supervisor's page, then maybe a ruling, and an operator reads text a policyholder wrote. The claim test sends an operator result whose enum is replaced by an instruction and whose object has an extra `instructions` field, and nothing is flagged. The Worker logs two `supervision.unparsed` lines, and neither holds the attack's text.

The tradeoff is that the reader is unforgiving while Twilio's payload is unconfirmed. If a real result spells a field differently, every result is dropped, and the only sign is a `supervision.unparsed` log line with the shape. We chose to drop a result we can't read, and log its shape, over keeping a result we had to guess at.

### Guidance is a kind from a fixed list with typed parameters

A ruling publishes guidance of one kind, `contractor_availability`, with one parameter, `appointment_kind`, which is `inspection` or `policy_review`. The database's `guidance_entries_parameters_valid` CHECK and `readGuidanceParameters` in `src/guidance.ts` both refuse any other key or value, whoever writes. Publishing the same kind and scope again replaces the active entry with the next version, and every version stays.

The alternative was the common one: let the supervisor type a lesson, such as "check with the roofer before you move anything," and add it to the prompt. We didn't choose it because a typed lesson is text a model follows or doesn't, and text a person types is a path for prompt injection into every later conversation. A kind with typed parameters is something code can enforce.

The tradeoff is that a supervisor can only say what the list lets them say. A new kind of guidance needs a database migration, code that enforces it, and tests, so each new kind is a change someone reviews.

### We enforce guidance at the tools and again in the database

The turn builds a slot guard from the firm's active guidance and the contractor's weekly windows. The open-slot search keeps only slots inside a window, the reschedule tool checks the guard again before it writes, so a slot offered before the guidance existed is refused, and a contractor with no windows on file fits no slot at all. Then `appointment_reschedule` runs the same check in the database (`guidance_allows_slot`) and refuses a slot that breaks it with `VL010`. It also refuses a time that has passed, with `VL016`, for the agent and the supervisor. The two hours' notice is only in the assistant's tool, because a supervisor may book sooner.

A refused pick ends the turn. Nothing else is booked in it, and code writes the reply, with new times it lists itself. We don't leave that to the model, because a model could book a time the policyholder never saw, or say the refused one is booked.

Visitline also checks guidance in its `appointment_reschedule`, but only when the caller is the firm's agent account, and refuses a slot that breaks it with `VL010`. Staff there can still book any time. We check every caller here, because a person, a script, or a future tool with a bug can call the booking function without going through the assistant's tools, and the claim is about what the system does, whoever asks. The claim test calls `appointment_reschedule` as the agent and as the supervisor with a morning time, and both are refused.

The alternative was to rely on the prompt, with a sentence telling the model to check the contractor's hours. We didn't choose it because the model is the one part of the system that reads untrusted text. The tradeoff of checking twice is that the TypeScript guard and the SQL function must agree. The claim test runs both, and taking either away fails a test.

### We book a time nobody was shown only when the message names it

A model can list open times and book one of them in the same turn. That's right when the policyholder wrote "Can you move it to Tuesday at 9am?", and wrong when they wrote "Can we move the inspection?" Code can't tell what a sentence means, so `src/requested-time.ts` checks something narrower. The message must have a clock time and a day, both must match the slot, and the rest must be one of a few plain ways to ask, such as "can you move it to" or "how about". Any other wording makes the answer no, and so does a question such as "Do I need to be there Tuesday at 9am?" Then nothing is booked, and the policyholder gets the open times and picks one.

A message can also name the inspection they have now, as in "Can you move my inspection on Tuesday at 9am?" That isn't one of the ways to ask, because after "move" the time must follow "to". A weekday and a clock time that are also the booked inspection's get the list, unless the message gives the date.

The alternative was to accept any message that contains the day and the time. We didn't choose it because "Tuesday at 9am doesn't work for me" contains both. The tradeoff is that some plain requests cost one more message, such as "My sister can be there Tuesday at 9am", "next Tuesday at 9am", or a time in another language.

A shown time has the same kind of rule. It's booked only when the whole message is a plain choice of it, such as "2", "The first one, please", or "Thursday works", or a plain request for its day and clock time. One word the code doesn't know means it isn't plain, so "Not the first one", "First, is the adjuster licensed?", and "2 of those are too early" book nothing, whatever the model picks. The policyholder gets the list and is asked again. If that happens twice in a row, the reply asks for only the number and says who to contact, so the same sentence never gets the same reply for ever. When the whole message is a no it knows, such as "None of those work for me", the reply says what's still booked.

We first tried to stop only the picks that code could tell were wrong, and let the model choose in any other message. That needed a list of every way to say no, and "I can't do the first one" wasn't on it. The tradeoff is that some clear choices cost one more message, such as "No, the second one", or a choice in another language.

This is what stays possible:

- A message can be one of the plain ways to ask and mean something else, such as "Tuesday at 9am", about the inspection they think they have. If that time is open, and the model lists it and picks it, it's booked.
- A model that calls no tool writes its own reply, and could claim a booking in it. Code can't judge the words, so it ends that reply with "Right now, your inspection is" and the time that's booked.
- The turn doesn't know when a text was written. If "1" and "2" arrive before the reply to "1", and that reply has a new list, "2" is read on the new list, which the policyholder hadn't seen. If your channel knows when each text was written, pass no `offeredSlots` for one that was written before the last list was sent.
- Guidance is read again before every list. A ruling published after that read isn't in the list, but the pick is refused, by the tool or the database.
- The rule-based stand-in model reads one message at a time, so it doesn't know what "Yes, please" answers. The reply that code writes for a number with no list behind it no longer asks a yes-or-no question. The stand-in's own question still does.

### We add one guidance sentence to the prompt, and it decides nothing

With guidance active, one sentence built from the kind and its parameters goes in a `<firm_guidance>` section of the system prompt, so a real model can explain why it offers only afternoons. The sentence never decides anything. The claim test takes the section out of every request and gets the same booking. The rule-based stand-in model in `fakes/` never reads the system prompt at all, and still books the right time once the guidance is published.

The alternative was no sentence. We kept it because a model that knows why the times are limited writes better replies. The tradeoff is a few dozen tokens in each guided turn.

### The staff note lives where the agent can't read it

A ruling can carry a note for staff, such as "The roofer works afternoons only." It's stored in `guidance_notes`, which only supervisors can read. The agent's port never asks for it, and row-level security would return nothing if it did. The claim test publishes a note that carries an attack, and checks that no model request contains it.

The alternative was a note column on the guidance row the agent reads. We didn't choose it because the agent would then read text a person typed, and any code that builds the prompt from that row would pass it to the model. The tradeoff is a second table and a join for staff pages.

### The supervisor's pages are scaffolding around the pattern

The Worker serves a list of flags and a page for each one. They're plain HTML from the server with no scripts, so they work on a phone and by keyboard. The page signs in with Supabase Auth, keeps the token in an httpOnly cookie, and makes every call as the supervisor. The database's own rules decide what that person may see and do, and another firm's flag reads as missing. None of the pattern's lines changed for it, so the pages aren't counted in the table above. `make flags` and `make rule` still work without them.

What the page says about a ruling is worked out from the guidance as it is now. If someone withdrew the guidance since, the page says that. If another ruling asks for the same, the page says that too.

The alternative was a script in the browser that calls Supabase directly. We didn't choose it because a script would then hold the token. The tradeoff is that a page doesn't update by itself. A supervisor loads it again to see a new flag, and nothing tells them that one is waiting.

### Guidance stays while any ruling asks for it

Two flags can each get a ruling that publishes the same guidance. The later version replaces the earlier one, and both rulings still ask for it. When one of them is changed, `supervision_rule` ends that ruling's version and makes the newest version active again that another ruling in force asks for. The guidance ends when no ruling in force asks for it. Until 0.4.0 it ended with the last ruling that published it, and the assistant went back to booking any time.

Withdrawing is different, because it's a decision about the guidance and not about one flag. `guidance_withdraw` ends it for every ruling that asked for it, and the page says how many before anyone selects the button. Changing one of those rulings later doesn't bring it back. The alternative was to withdraw it for one ruling at a time. We didn't choose it because a supervisor who withdraws guidance expects the assistant to stop following it.

Rulings and withdrawals in one firm take turns, with a lock held until each one is saved. Without it, two supervisors who change two rulings at the same moment could each miss the other's change. The tradeoff is that a firm saves one ruling at a time, which takes milliseconds.

### A ruling can't replace one the supervisor never saw

`supervision_rule` lets a later ruling supersede an earlier one, and the earlier one's guidance can end with it. That's right when a supervisor has read the ruling they're changing. It's wrong when a colleague ruled while the page was open, or when a double click sends the form twice.

The form carries the ruling its page showed, and `supervision_rule_if_unchanged` compares that with the one in force while it holds a lock on the flag. If they differ, it refuses with `VL017`, and the page shows the ruling that's in force. The alternative was a check in the Worker before the call, with no migration. We didn't choose it because two posts at the same moment can both pass such a check before either one writes. The tradeoff is one more function in the database. `make rule` still calls `supervision_rule` directly, because it reads the newest open flag right before it rules.

### A ruling leaves the flagged visit where it is

After a ruling of a problem, the assistant follows the guidance, and the visit that was booked wrongly is still booked wrongly. The page and `make rule` say so, and say that someone needs to contact the customer. They read the appointment each time, so once the visit has been moved to a time that fits, or canceled, they say that. The list of flags keeps those visits above the other decided ones until then. A visit can also move before anyone rules, and then the flag would look like a mistake, so a flag keeps the time its visit had when it was raised. The alternative was to move the visit as part of the ruling. We didn't choose it because the customer agreed to the time it has now, and nobody has asked them about another one. The tradeoff is that a person still has to make contact, and nothing here checks that they did.

### The firm comes from the conversations the firm's own channel handled

A Conversation Intelligence result names a conversation id and nothing about the firm, and one configuration can be shared by every firm. The Worker signs in as each firm's agent and asks whether that firm's `channel_conversations` holds the id. Row-level security answers for each firm separately, and a unique index keeps a conversation id in one firm at most. A result for a conversation no firm recorded is dropped.

The alternative was one Conversation Intelligence configuration per firm with its own webhook path, such as `/intelligence-webhook/quarrystone`. We didn't choose it because a path is configuration that must match on both sides, and a mismatch files one firm's flags under another with no error. The tradeoff is one sign-in per firm per isolate, and a lookup that asks every firm. That's fine for a few firms. A vendor with hundreds would need a lookup that doesn't sign in as each one.

### Every verified request gets a 200

The Worker answers 200 as soon as the signature checks out, and reads and records under `waitUntil`, so Twilio never retries a delivery the Worker already has. A flag is unique per firm, delivery, and rule, so a retried delivery adds nothing. The tradeoff is that a flag that fails to record isn't delivered again. The Worker logs a `supervision.flag_failed` line for each one.

### We test against a full Supabase stack

The claim rests on Supabase Auth and row-level security: the agent and the supervisor sign in, and the policies read `auth.uid()` from their tokens. The tests sign in exactly as the Worker and the scripts do. The blueprint's stack has its own project id and ports 54500 to 54509, so it runs next to any other local stack. The tradeoff is a heavier CI job, which needs Docker. On your own machine, a Mac with Apple silicon can run the same database without it.

## What's assumed about Twilio's payload

In Visitline, the supervision operators' first real results arrived on December 11, 2026, all three in one webhook, each with `metadata.system.inputCharacters`, `outputCharacters`, and `resolvedModel`. That delivery confirmed three things. A rule's results arrive together in one body, each result names its operator in `operator.displayName`, and `metadata.system` and `executionDetails` sit beside each result. The tests now read that delivery, with its ids removed, as a fixture. The reader follows Twilio's [Rule Execution webhook](https://www.twilio.com/docs/conversations/intelligence/webhooks/rule-execution) and [Create Operator](https://www.twilio.com/docs/api/intelligence/v3/operators/create-operator) pages, read December 11, 2026. The other assumptions below haven't all been checked against that delivery, so treat the rest as unconfirmed.

| Assumption | What a first real result would confirm |
|---|---|
| A delivery is a JSON body with `conversationId` and `operatorResults` at the top level, or under `data` | Where the conversation id and the results sit, from the `supervision.unparsed` or `intelligence.unrouted` lines |
| The conversation id is the same id the channel recorded for the conversation | That the Worker can find the firm from it |
| Each result names its operator in `operator.displayName`, or `operator.name` as the Twilio Agent Connect SDK spells it | Which field carries the name, and that it's the display name setup gave |
| A JSON operator's `result` is an object with exactly the schema's keys, since Twilio sets `additionalProperties` to false and marks every field required | That no key is missing or added, and that enums come back exactly as defined |
| `outputFormat` is `JSON` on each result | That the field is present and spelled this way |
| The webhook is signed like other Twilio webhooks, over the URL with `bodySHA256`, with the shared signing key or the auth token | Which secret signs it, from the `webhook.signature` line, and that `bodySHA256` is in the URL |
| A delivery has no event id of its own, so a flag is unique per firm, rule, and the SHA-256 of the body | Whether a retry sends the same bytes, and whether an event id exists to use instead |

Operators are matched by display name. The ids setup records aren't checked against the webhook yet. The documentation doesn't say how a CLASSIFICATION operator names its labels, so both operators output JSON with enums.

## What has been tested

Automated tests cover the claim against this blueprint's local Postgres with row-level security, the Worker's own fetch handler, and a fake Twilio API for setup. They also cover the supervisor's pages: who can sign in, what each one sees, a ruling and the conversation after it, forged and repeated forms, and two supervisors who rule at once. The tests set their clock to 10:00am in New York on the Monday after today, so the dates follow the calendar and the tests pass on any day. The same two messages book Tuesday at 8:00am before the ruling and 1:00pm after it. Taking the guard away from the tools fails 15 of the claim test's 23 tests, removing the database check fails 1, letting the reader accept extra keys fails 7 tests, and letting every account read every firm's guidance fails 2. We measured these by making each change by hand and running `make test`.

Nothing in this blueprint has been tested by a person on a real Twilio account. This blueprint's operator setup hasn't run on a real account. In Visitline, Visitline's own setup created three custom supervision operators on a real account on December 11, 2026, and their first results arrived after a reminder call that afternoon, raising no flag, correctly, since the visit wasn't moved. Texts are built and tested against fakes, and switching them on is left to you, with your own carrier registration, so no text has reached a real phone through it. The operators' judgment hasn't been measured: the tests use a stand-in that answers from what really happened. An automated agent followed the README in a fresh copy of the blueprint, on the local path, with the Docker images already downloaded, and that run timed the workshop guide. No person has followed it yet.

## What has run against real Twilio

Every row comes from the project's [testing status page](https://github.com/busse/blueprints-for-twilio/blob/main/docs/testing-status.md). Rows that name Visitline describe the working demo this blueprint was cut from, and the blueprint itself hasn't run on a real account.

| What | Status |
|---|---|
| This blueprint's claim test: operator results to flags, a ruling's guidance enforced at the tools and the database, and the dry operator setup | Run automatically against a real local Postgres and the first real delivery of operator results, with its ids removed, in the blueprint's own CI job. No person has run it on a real account. |
| This blueprint's pages for supervisors | Run automatically against a real local Postgres in the blueprint's own CI job, and by a script in a headless Chrome on December 29, 2026. No person has used them. |
| This blueprint's README and workshop guide, followed in a fresh copy | Run automatically against the local path by an automated agent, with the Docker images already downloaded. No person has followed them. |
| A Twilio Conversation Intelligence result reaching Visitline after a real call | Run on a real account by a person, on December 11, 2026. The end-of-conversation summary arrived 2 seconds after the call's receipt. After a reminder call that afternoon, one webhook carried the three custom supervision operators' results, 3 seconds after the call's receipt. |
| This blueprint's two supervision operators and their end-of-conversation rule created on a Twilio account | Not run. This blueprint's `make setup-operators` is tested only against a fake Twilio API, dry run included. Visitline's own setup command, `make supervision-operators`, created its three custom supervision operators on a real account on December 11, 2026, set to run when a conversation ends. Their first results arrived that afternoon. |
| A supervision flag raised from a real operator result | Not run. The supervision operators' first real results, on December 11, 2026, correctly raised no flag, because the call didn't move the visit. In Visitline it's run automatically against the first real delivery of operator results, with its ids removed, and a real local database. |
| A ruling's guidance changing what the assistant offers on a real call or text | Not run. In Visitline it's run automatically against fakes and a real local database, and in the evaluation harness against a real model on December 11, 2026. |
| A policyholder's text reaching the assistant | Not run. Visitline's text channel is built and tested automatically against fakes, and switching it on is left to you, with your own carrier registration for US application-to-person messaging. No text has reached a real phone. |
| The Worker deployed to Cloudflare | Not run |

## What is not confirmed

- Every assumption about the payload in the table above
- That the two operators judge real conversations the way their prompts ask
- `make setup-operators` on a real account, which has run against a fake Twilio API only
- The Worker on a real Cloudflare account, and the database on a hosted Supabase project

## Deploy it

The blueprint doesn't create the channel or the Conversation Intelligence configuration. Use the `make setup-twilio` of the [Twilio Agent Connect on Cloudflare Workers](../agent-connect-on-workers/) blueprint for those, and keep its API key and signing key.

1. Create a Supabase project and run the eight migrations. Create each firm's agent and supervisor accounts and memberships with generated passwords. Don't run `supabase/seed.sql` there. Its passwords are for the local stack only.
2. Copy `.env.example` to `.env`, fill in section 2, and run `make setup-operators DRY_RUN=1`. Read the plan, then run `make setup-operators`.
3. Sign Wrangler in with `npx wrangler login`, set every name in section 1 as a Worker secret with `npx wrangler secret put <name>`, and run `make deploy`. The supervisor's pages are at the Worker's address, and they need no setting of their own.
4. In the platform blueprint's channel, call `handleTurn` with `createAgentPort` for each message, and record each conversation id with `recordConversation`.

None of these steps has run for this blueprint.

## What to try

- Run `make withdraw`, then `make conversation`. With the guidance withdrawn, the assistant books a morning again.
- Delete Fernwhistle Roofing's windows from `contractor_availability` and run the conversation. The guard fails closed and offers nothing.
- Add a second guidance kind, such as a minimum notice in hours. You'll need the enum, the CHECK, the guard, the database check, and a test for each.

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.
