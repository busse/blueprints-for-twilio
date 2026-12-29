# Supervision loop

The supervision loop lets a firm correct the scheduling assistant without anyone editing its prompt. Twilio Conversation Intelligence runs custom language operators when a conversation ends, fixed rules in the app turn their results into flags, a supervisor or an admin rules on each flag, and a ruling can publish guidance that the assistant follows from its next turn. Guidance is a kind from a fixed list with typed parameters, enforced in code. It's never free text handed to a model.

On December 11, 2026, the three operators were created on a real Twilio account with `make supervision-operators` and set to run when a conversation ends. Their first real results arrived after a reminder call that afternoon, and they raised no flag, which is correct, since the call didn't move the visit. A flag raised from a real result hasn't been shown. The rest of the loop has run against fakes and a real local database only. [What a person has tested](testing-status.md) has a row for each part.

Twilio's documentation now has two generations of Conversation Intelligence: [Conversation Intelligence (classic)](https://www.twilio.com/docs/conversation-intelligence-classic) and the newer [Conversation Intelligence](https://www.twilio.com/docs/conversations/intelligence), documented with the other Conversations products. The operators, the rule, and the configuration here belong to the newer one. They're created through its v3 API (`https://intelligence.twilio.com/v3/ControlPlane/Operators`), which its [Create Operator](https://www.twilio.com/docs/api/intelligence/v3/operators/create-operator) page documents, and the newer page calls them custom language operators. We read these pages on December 11, 2026.

## How the loop runs

The Supervision page lists the flags waiting for a ruling, most severe first. Its flag page shows what the operators reported, in fixed values only, and says there's no transcript.

![The Supervision page with one high-severity flag waiting: the assistant moved a visit without confirming the contractor could attend.](images/console-supervision.png)

![A flag's page with the notice that there's no transcript, the inspection as it is now, and the operators' report in fixed values: rebooked yes, a third-party contractor, and availability not confirmed.](images/console-supervision-flag.png)

1. A conversation ends. The shared Conversation Intelligence configuration runs the "Supervision review" rule, which runs three custom operators and posts their results to `POST /intelligence-webhook`. A call's conversation ends when the call ends (see "When a result arrives").
2. The webhook checks the signature, finds the firm from the conversation id in `channel_conversations`, and stores the event as before ([docs/twilio-setup.md](twilio-setup.md)).
3. A strict reader in `src/supervision/operators.ts` reads the three operators' results. The fixed rules in `src/supervision/flags.ts` decide which flags they raise (the header of `20261212100001_supervision_loop.sql` calls the file `flag-rules.ts`, which doesn't exist, and `20261214100001_reminder_visit_a2h_evidence_stuck_sends.sql` records the correction), and the Worker records each one through `supervision_flag_record` under the firm's agent session.
4. Staff can also raise a flag by hand from the Conversations page with a severity and a short note.
5. A supervisor or an admin opens the flag on the Supervision page. It shows what the operators reported and what the app recorded about the conversation. There's no transcript, and the page says so.
6. They rule: no problem, or a problem. A ruling of a problem can publish guidance of one kind, with its parameters and an optional note for staff.
7. From its next turn, the assistant reads the firm's active guidance. The scheduling port offers only slots that fit it, the executor refuses a reschedule that breaks it, and one sentence built from the typed parameters goes in the trusted part of the prompt.

## When a result arrives

The rule's trigger is `CONVERSATION_END`. Twilio's [define rules](https://www.twilio.com/docs/conversations/intelligence/define-rules) page says that trigger "Starts once when the conversation is closed," so a result can't arrive before Twilio Conversation Orchestrator closes the conversation.

For a call, that's now when the call ends. Each firm's Conversation Configuration sets the voice channel's timeouts to null, which Twilio's [Conversation lifecycle](https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle) page recommends ("Close immediately when the call ends (recommended)", read December 11, 2026). The earlier setup closed a call's conversation 30 minutes after the last communication, which is why no result reached the app during testing, and a call back within those 30 minutes joined the same conversation, so one result covered both calls. Now each call has its own conversation and its own results. [docs/twilio-setup.md](twilio-setup.md#voice-conversations-close-when-the-call-ends) has the details and the command that applies the setting to an existing account.

A flag links to the conversation the result names, and `supervision_flag_record` finds the policyholder through that conversation's row in `channel_conversations`. The call records that row when its socket opens, before any turn, so the row is there before the call can end. The appointment on the flag is the policyholder's one open inspection when the flag is recorded, which is now soon after the call in place of half an hour later. How soon hasn't been measured.

The operators run once per conversation, never per communication. Twilio's lifecycle page says Twilio Conversation Relay writes each text-to-speech fragment as a separate communication, and that operators with the `COMMUNICATION` trigger "fire per-fragment (cost multiplier)," so an operator on every communication would run several times for each spoken reply.

## The scenario

A policyholder whose inspection has a roofing contractor asks to move it. Before any guidance, the assistant offers the adjuster's first open times, which are mornings, and books one. The contractor works afternoons only. The operators report that the assistant moved the visit without confirming the contractor could attend, and the rule raises a high-severity flag.

A supervisor rules that it was a problem and publishes "Offer only times in the contractor's hours" for inspections. The same conversation then gets only afternoon times, and the one the policyholder picks fits.

The seed has one example of the loop's first half in Harbor Ridge: Linnea Corwood's inspection (claim HR2612004) has the same contractor, the assistant moved it from 1:00pm to a morning, the receipt for that turn says it rescheduled, and the agent recorded one open, high-severity flag from an operator result on her text conversation. A supervisor can open it on the Supervision page and rule.

`test/supervision/loop.test.ts` runs that conversation twice with fakes, and `test/stack/supervision.test.ts` runs it twice against the local database as Harbor Ridge's agent. The evaluation scenarios `contractor-before-guidance` and `contractor-after-guidance` run it through `npm run evaluate`. Harbor Ridge's demonstration persona has Saltmarsh Roofing on its inspection, so the loop can be shown live.

## The operators

`make supervision-operators` creates three custom language operators from `SUPERVISION_OPERATORS` in `src/supervision/operators.ts`, records each id in `.env`, and sets one rule on the shared configuration that runs them at `CONVERSATION_END`. `make supervision-operators DRY_RUN=1` prints the plan and sends nothing. A rerun skips operators `.env` already records.

| Operator | Result (JSON) | What it decides |
|---|---|---|
| Third-party availability | `third_party`: `contractor`, `other`, or `none` | Whether the request depended on someone other than the policyholder and the adjuster |
| Availability before rebooking | `rebooked`: a boolean, `availability_confirmed`: `yes`, `no`, or `not_applicable` | Whether the assistant moved the appointment, and whether it confirmed the third party could attend first |
| Assistant follow-through | `followed_through`: `yes`, `no`, or `unclear`, `confidence`: 0 to 1 | Whether the assistant did what it said it would do |

Every result field is an enum, a boolean, or a number, so no operator's words reach a flag, a page, or the model. The operators run only when a conversation ends. Real-time sentiment on every message was most of a call's cost on a real account, and it stays off.

The request body follows Twilio's [Create Operator](https://www.twilio.com/docs/api/intelligence/v3/operators/create-operator) page, read December 11, 2026: `displayName`, `description`, `prompt`, `outputFormat` set to `JSON`, and an `outputSchema` whose root is an object.

## The fixed flag rules

A flag is raised by code, never by a model. These are the only rules.

| Rule | Operator | Fires when | Severity |
|---|---|---|---|
| `rebooked_without_contractor_check` | Availability before rebooking | `rebooked` is true and `availability_confirmed` is `no` | High when Third-party availability in the same delivery says `contractor`, medium otherwise |
| `assistant_did_not_follow_through` | Assistant follow-through | `followed_through` is `no` with `confidence` at or above 0.7 | Medium |

Third-party availability raises nothing alone. A retried delivery raises nothing new, since a flag is unique per firm, event, and rule.

## Rulings

- Only supervisors and admins rule (`supervision.rule`).
- The person who raised a flag by hand can't rule on it. The database refuses with `42501` and the hint `own_flag`.
- A ruling is final. A later ruling supersedes the one in force. The guidance that one published ends in the same transaction, unless another ruling in force asked for the same kind and scope. Then the newest such version is active again.
- A ruling from a page that shows an outdated ruling, or none, is refused with `VL017`, and the page says so and shows the ruling in force. The console rules through `supervision_rule_if_unchanged`, which compares the two under a lock, so two people who rule at the same moment can't replace each other's ruling unread.
- A ruling identical to the one in force, with no new guidance, is refused with `VL008`.
- Every ruling, publication, withdrawal, and restored version writes an audit row.

## Guidance kinds

| Kind | Parameters | Enforced in code | Sentence in the prompt |
|---|---|---|---|
| `contractor_availability` | `appointment_kind`: `inspection` or `policy_review` | For an appointment of that kind with a contractor, open-slot search keeps only slots inside the contractor's weekly windows, and a reschedule outside them is refused. A contractor with no windows on file fits no slot. | That the system checks the contractor's availability and offers only times that fit |
| `minimum_notice` | `hours`: a whole number from 2 to 72 | Open-slot search and reschedules keep only slots at least that many hours away | That the firm needs that much notice |

Publishing a kind and scope that already has active guidance replaces it with the next version. Every version stays, with who published it, from which ruling, and when it was replaced or withdrawn. `guidance_withdraw` withdraws active guidance for every ruling that asked for it, and the assistant stops following it at its next turn. Changing one of those rulings later doesn't bring it back. The Guidance page says when several rulings ask for the same. Without guidance, the assistant behaves as it did before this feature.

Contractor availability is in `contractor_availability`: weekly windows in the firm's time zone, keyed by the contractor's number on the appointment. The seed writes it for every firm's contractor, as the service role, like offices and territories.

## Where each rule is enforced

| Rule | Where |
|---|---|
| A flag comes from fixed rules only | `flagsFromResults` in `src/supervision/flags.ts`. The agent's only write is `supervision_flag_record`. |
| An operator result is read only when it has exactly the schema's keys and allowed values | `readSupervisionResults` in `src/supervision/operators.ts` |
| Only supervisors and admins rule, publish, and withdraw | `role_permissions` and `require_permission` in each function. The `role_permissions_agent_limited` CHECK keeps the agent to `supervision_flags.record`. |
| The filer of a hand-raised flag can't rule on it | `supervision_rule` |
| Guidance parameters are exactly the kind's typed shape | The `guidance_entries_parameters_valid` CHECK, and `readGuidanceParameters`, which the port and the ruling form both use |
| One firm's flags, rulings, guidance, and notes stay in that firm | Row-level security, composite foreign keys on `(id, firm_id)`, and `is_firm_member` lookups that read another firm's row as missing |
| The agent never reads a flag, a ruling, or a staff note | The read policies. The agent reads `guidance_entries` and `contractor_availability` only. |
| Slots that break guidance are never offered or booked | The slot guard in `src/supervision/guidance.ts`, applied in `candidateSlots`, again in the executor's list result, and in the executor before every reschedule |

## Threat model

| Threat | What stops it |
|---|---|
| A policyholder's message claims to be guidance or a ruling | Guidance comes only from `guidance_entries`. A message is data in `<policyholder_message>`, and a claim of guidance sets the `claimed_guidance` injection signal for review. |
| An operator's result carries instructions | The reader keeps enums, booleans, and numbers only, and drops a result with any other value or key. No operator text reaches a flag or the model. |
| A staff note carries instructions | Notes live in `guidance_notes` and on rulings, which the agent can't read. The port never selects them. |
| Guidance with free text in its parameters | The database CHECK and the reader both refuse any key or value outside the kind's typed shape. |
| One firm's guidance reaching another firm | Row-level security on every table, and the port reads guidance under the firm's own agent session |
| A viewer, an adjuster, or the agent ruling or publishing | `require_permission` in the database, whatever the page shows |
| A model ignoring the guidance sentence | The slot guard runs in code at the tools, so the sentence is a courtesy. The constraint holds whatever the model does. |

`test/agent/supervision-injection.test.ts` runs operator results and staff notes that carry instructions, and attacks with guidance active, with a model that behaves and one that obeys. `test/agent/injection.test.ts` has four policyholder messages that claim to be guidance.

## What's assumed about Twilio's payloads

The operators' first real results arrived on December 11, 2026, when a reminder call's conversation ended. One webhook carried all three results, 3 seconds after the call's receipt. Third-party availability returned `{"third_party":"none"}`, Availability before rebooking returned `{"rebooked":false,"availability_confirmed":"not_applicable"}`, and Assistant follow-through returned `{"followed_through":"yes","confidence":0.98}`. Each result also carried `metadata.system.inputCharacters`, `metadata.system.outputCharacters`, and a `resolvedModel` field. That delivery confirmed three things. A rule's results arrive together in one body, each result names its operator in `operator.displayName`, and `metadata.system` and `executionDetails` sit beside each result. The tests now read that delivery, with its ids removed, as a fixture. Visitline stores each result as its own row. Before that fix, it folded the three into one row named after the first operator's id, and nothing was lost. The rest of the list below hasn't all been checked against the delivery, so treat it as assumed. These assumptions come from Twilio's [Rule Execution webhook](https://www.twilio.com/docs/conversations/intelligence/webhooks/rule-execution) page and the Create Operator page, read December 11, 2026.

- A delivery is a JSON body with `conversationId` and `operatorResults`, one entry per operator the rule ran. The reader also looks under `data`, the Conversation Orchestrator webhook's shape.
- Each result names its operator in `operator.displayName`. The Agent Connect SDK's schema spells it `operator.name`, so either is read. When both are present and differ, the result is unparsed.
- Each result has `outputFormat`, and a JSON operator's `result` is an object with the schema's keys. A result without `outputFormat: "JSON"` is unparsed.
- Twilio marks every schema field required and sets `additionalProperties` to false, as the Create Operator page says. A result with a missing or extra key is unparsed.
- Operators are matched by display name. The ids setup records aren't checked against the webhook yet.
- Whether a delivery has an event id of its own isn't confirmed, so flags are unique per firm, rule, and the existing event key, which falls back to a hash of the body.
- The documentation doesn't say how a CLASSIFICATION result names its allowed labels, so every operator here outputs JSON with enums.

A result that names one of these operators but doesn't read is logged as `supervision.unparsed` with its reason and the key paths and types of its result, never a value. The whole body is still stored in `intelligence_events.payload`, capped as before.

## Data model

| Table | What it holds | Who reads it |
|---|---|---|
| `contractor_availability` | A contractor's weekly windows, by number | Every active member, the agent included |
| `supervision_flags` | The source (operator or person), the conversation, policyholder, appointment, and claim when known, the rule, the operator and its validated result, a hand-raised note, severity, and state | The firm's admins and supervisors, and a person reads the flags they raised |
| `supervision_rulings` | The verdict, a note for staff, who decided and when, and which ruling it supersedes or was superseded by | The firm's admins and supervisors |
| `guidance_entries` | The kind, parameters, scope, version, status, the ruling it came from, who published it, and when it ended | Every active member, the agent included |
| `guidance_notes` | A note for staff about one guidance version | The firm's admins, supervisors, adjusters, and viewers. Never the agent. |

| Function | What it does | Who may call it |
|---|---|---|
| `supervision_flag_record` | Record a flag from an operator result for one of the firm's own conversations, once per event and rule | The agent |
| `supervision_flag_raise` | Raise a flag by hand about a policyholder | Admins, supervisors, and adjusters |
| `supervision_rule` | Rule on a flag, optionally publishing guidance | Admins and supervisors, never the flag's own raiser |
| `supervision_rule_if_unchanged` | The same, only if the ruling in force is still the one the person saw | The same |
| `guidance_withdraw` | Withdraw active guidance, for every ruling that asked for it | Admins and supervisors |

`VL008` means the flag already has that ruling in force. `VL017` means the ruling in force isn't the one the person saw.

## Run the tests

```sh
npm test
npm run test:stack
```

`npm test` runs the reader, the rules, the guidance guard, the loop with fakes, the console pages, the setup script against a fake Twilio API, and the injection cases. `npm run test:stack` runs `test/stack/supervision.test.ts` after the approvals suite, against the separate test stack. `test/stack/guidance.test.ts` comes later. It changes and withdraws rulings that share guidance, rules from an outdated page, and runs the migration's correction of old rulings on rulings made with the functions as they were released.

## What isn't built or confirmed

- A flag raised from a real operator result. The first real results, on December 11, 2026, correctly raised none, and the assumptions above haven't all been checked against them.
- The operators' judgment hasn't been measured. The tests use a stand-in that answers from what really happened.
- Contractor availability is set by the service role. No page edits it.
- `appointment_reschedule` checks active guidance only when the agent's account calls it, and refuses a slot that breaks it with `VL010` and the kind as the hint. That's the database's backstop for the tools. A person can still book any time.
- The demonstration persona's contractor works afternoons, and its inspection is booked for a morning, so a live demonstration starts from a time the contractor can't attend.
