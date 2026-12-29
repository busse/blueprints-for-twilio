# What a person has tested

This page separates two kinds of evidence. Automated tests run in CI on every change. A person's test means someone used the feature on a real phone or in a real browser, against a real Twilio account, and saw it work.

A feature that is built and passes its automated tests is still listed as untested by a person until someone has done that. Last updated on December 28, 2026.

The tests by a person on December 10 and 11, 2026, and the runs on a real account on those days, used version 2.7.0 of the Agent Connect SDK. The project then moved to 2.8.0. On December 24, 2026, a person placed three calls on 2.8.0. Everything else on 2.8.0 has run only in automated tests.

## Texts are built and switched off

US carriers deliver application texts only from a number registered for application-to-person messaging. This project hasn't registered, so texts aren't switched on anywhere, the planned live demo included, and no text has been sent to or received from a real phone.

Everything that uses texts is built and tested automatically against fakes of Twilio's services. That covers the SMS channel, reminders by text, a text that says STOP, and the text that tells a supervisor a proposal is waiting. Switching texts on is left to you, with your own carrier registration. Reminders by text and approval texts also need a text sender connected in place of the one that sends nothing (`textPortOf` in `src/reminders/voice-port.ts` and `approvalTextSenderOf` in `src/approvals/jobs.ts`). None of it has been tested by a person.

## By feature

| Feature | Automated tests | Tested by a person |
|---|---|---|
| Inbound phone call to one firm's number: greeting, caller recognized by number, confirm a visit, move a visit within policy, hand a person-only question to a person | Yes | Yes, on December 10, 2026: five conversations on six calls. The first call was refused at the Twilio Conversation Relay socket before any conversation. One conversation ran on the rule-based stand-in model and four on Claude Haiku 5.5. Again on December 11, 2026: the visit moved within policy by voice to Thursday, December 17, 8–10am, and a coverage question was handed to a person and the line ended the call itself. Again on December 24, 2026, on version 2.8.0 of the SDK: three calls. One confirmed a visit, one moved a visit from 10:00am to 8:00am the same day and asked for a Saturday, and one changed nothing before the caller hung up. |
| The welcome greeting heard to the end through line noise, and a first reply that names the firm when the greeting may have been cut off ([docs/voice-channel.md](voice-channel.md#line-noise-and-the-greeting)) | Yes, on a fake clock, in Miniflare with the real SDK, and against a real local database | Partly. Found by a person on December 11, 2026, when line noise cut the greeting off and the first reply named no firm. On a later call that day, at 10:30am, a person heard the greeting to the end. The first reply naming the firm after a cut-off greeting hasn't been tested again by a person. |
| A caller who says they need nothing more gets a goodbye and the line ends the call, with no handoff, and the model's notes to itself are never spoken ([docs/voice-channel.md](voice-channel.md#what-the-call-at-1030am-on-december-11-2026-changed)) | Yes, against fakes, in Miniflare, and in the evaluation harness's dry mode | Partly. The three defects were found by a person on December 11, 2026, and fixed. On the reminder call that afternoon, a person said they needed nothing else and the line ended the call, though its last words were "Thank you for calling" on a call the firm placed. That call's opening went badly (see "The reminder call on December 11, 2026"). |
| The same call with the faster streamed replies | Yes | Partly. Streaming was on for the call at 10:30am on December 11, 2026, and it let the model's note to itself reach the caller. That's fixed, and not yet tested again by a person (see below). |
| Inbound calls to the other three firms' numbers | Yes | No. Only one number has been bought. |
| A request outside policy, filed as a proposal during a call | Yes | Yes, on December 11, 2026: a request for a weekend filed a proposal for a supervisor by voice. Again on December 24, 2026. On the December 10 calls, one call ended before a proposal was filed, and on a later call the tool ran but filed nothing new because a seeded proposal was already pending for that inspection. Nobody has approved one. |
| Twilio's webhooks arriving signed with a shared signing key | Yes | Yes, seen on real calls |
| Inbound text message | Yes, against fakes | No. Texts are switched off. See above. |
| Reply by text message | Yes, against fakes | No. Texts are switched off. |
| A conversation that starts by text and continues by voice | Yes, against fakes | No. Texts are switched off. |
| Firm console: Today, Approvals, Handoffs, Conversations, Policies, Ledger | Yes, against a real local database | No |
| Sign-in for each role, and each firm seeing only its own data | Yes, against a real local database | No |
| Twilio Conversation Intelligence results after a call, each operator result stored as its own row | Yes, against the first real delivery of operator results, with its ids removed, and against payloads shaped from Twilio's documentation | Yes, on December 11, 2026: the end-of-conversation summary arrived 2 seconds after the call's receipt, the first real operator result the app has stored. Only the summary operator ran. After the reminder call that afternoon, one webhook carried three custom operators' results. The app stored them as one row then, named after the first operator, and losing nothing. It now stores each result as its own row. |
| Cost receipts compared with Twilio's own usage records | Yes | Twice: by hand on December 10, 2026, and against a usage report covering December 10 and 11, 2026 |
| Setup, status, and teardown scripts on a real Twilio account | Yes | Setup and status, yes. Teardown, no. |
| The documentation site | Built and link-checked in CI | No |
| The first blueprint, copied and run by someone following only its README | Its own CI job | No |
| Each pattern blueprint's README and workshop guide, followed in a fresh copy | An automated agent followed the README in a fresh copy, on the local path, with the Docker images already downloaded, and timed the workshop guide. For the receipts blueprint, which needs no Docker, the same run without it. | No. No person has followed a blueprint's README or workshop guide. |
| The multi-tenant blueprint: two firms from one deployment, with each firm's data and Conversation Memory kept apart | Its own CI job, against a real local Postgres and a fake Twilio | No |
| Each firm's Conversation Memory store kept apart on Twilio's real service, by `make prove-tenant-memory` in Visitline or the multi-tenant blueprint ([docs/twilio-setup.md](twilio-setup.md#prove-each-firms-memory-store-keeps-to-itself)) | Yes, against a fake Conversation Memory service, dry run included. Also run on a real account by a script, once, on December 11, 2026: Visitline's `make prove-tenant-memory REAL=1` between two of its four firms found the stores isolated (see below). The blueprint's own command hasn't run on a real account. | No. No person watched each call of the scripted run. |
| The per-conversation receipts blueprint: receipts, the meter's figures saved between texts, cost per saved appointment, and the dry usage report | Its own CI job, against D1 in Miniflare and fake usage records | No |
| The outbound reminders blueprint: reminder calls released only within its rules and once each, the identity check, opt-outs, and rebooking to an open time | Its own CI job, against a real local Postgres and a fake Twilio | No |
| The supervision loop blueprint's pages for supervisors: sign-in, a flag, a ruling, and guidance | Its own CI job, against a real local Postgres, and a script in a headless Chrome on December 29, 2026 | No |
| The supervision loop blueprint: operator results to flags, a ruling's guidance enforced at the tools and the database, and the dry operator setup | Its own CI job, against a real local Postgres and the first real delivery of operator results, with its ids removed | No |
| The human approval blueprint: a proposal decided with a passkey, refused without one, and declined at its deadline | Its own CI job, against a real local Postgres with a software passkey. Also run in a headless Chrome with a virtual authenticator. | Partly, on December 25, 2026: a person added a real, synced passkey through an HTTPS tunnel and approved one proposal with it, and the visit moved. The device and browser weren't recorded. Nobody has declined a proposal by hand. |
| Deployment to Cloudflare | No. The manual deploy workflow is checked by unit tests and has never run. | No. The app has only run locally behind a tunnel. The live demo is planned and isn't running. |
| Call state that survives a restart of the call's Durable Object, with the call reconnecting and one receipt | Yes, in Miniflare and on a fake clock | No |
| The call status callback closing a call's records once, and recording an abandoned call | Yes, in Miniflare and on a fake clock | Partly. On December 24, 2026, the callback arrived for three real calls, signed with the shared key, after each call's records were written, and each call has one receipt. An abandoned call hasn't been tried. |
| A question about a visit's time answered without confirming the visit, and a caller who heard the greeting not introduced to the assistant again | Yes, against fakes | No. Both faults were found by a person on December 24, 2026, and fixed the same day. No real call has run since. |
| A call recorded through Twilio's Recordings API ([docs/voice-channel.md](voice-channel.md#can-a-call-be-recorded)) | No. The app doesn't record calls. | Yes, on December 24, 2026, by a separate script, with the caller's agreement. The caller heard both voices clearly. |
| A call's Twilio Conversation Orchestrator conversation closed when the call ends (voice `statusTimeouts` null), with the end-of-conversation summary arriving soon after, and a call back starting a new conversation ([docs/twilio-setup.md](twilio-setup.md#voice-conversations-close-when-the-call-ends)) | Yes, against a fake Twilio API, dry run included, and the call session with a fake SDK | Yes, on December 11, 2026: the setting was applied to the real account, the call's conversation closed when the call ended, and the summary arrived 2 seconds after the call's receipt. A call back starting a new conversation wasn't tried. |
| An abandoned call's receipt with the outcome "Call ended early" on the Conversations page and its own row in the cost report, never as a saved inspection | Yes, against fakes and a real local database | No |
| The alarm that closes a call nobody calls back about, once, and removes the caller's number from the call's storage | Yes, on a fake clock with in-memory storage. No real alarm has fired in Miniflare. | No |
| A turn's prompt cache figures marked not measured when one model call didn't report them | Yes | No |
| SMS segment counts for GSM-7 text, extension characters, and UCS-2 text with emoji | Yes, against the published rules | No. No text has reached a real phone, so no count has been compared with Twilio's. |
| The holding line when the model is slow, and the handoff reply past a turn's time limit | Yes, on a fake clock | No |
| Interruption handling: speech stops, and the next turn's history holds only what the caller heard | Yes, in Miniflare | Yes, on December 11, 2026: the caller interrupted the assistant mid-reply, with one `voice.interrupted` event. What the next turn's history held wasn't checked. |
| Passkey registration in the firm console | Yes, with a software passkey and against a real local database. Also run in a headless Chrome with a virtual authenticator. | No |
| Passkey sign-off on an approval | Yes, with a software passkey and against a real local database. Also run in a headless Chrome with a virtual authenticator. | No |
| Passkey removal by its owner or an admin, and a removed passkey refused | Yes, against a fake database and a real local database. Also run in a headless Chrome. | No |
| The supervisor's approval text when a proposal is filed, claimed and checked again before sending | Yes, against a fake text sender | No. Texts are switched off. See above. |
| Proposal expiry on a schedule, with the policyholder told the outcome | Yes, through the scheduled handler against a real local database | No. Locally the scheduled jobs run only when a person triggers them with `make run-jobs`. |
| The supervision operators and their end-of-conversation rule created on a Twilio account | Yes, against a fake Twilio API, dry run included | Yes, on December 11, 2026: `make supervision-operators` created the three custom operators (Third-party availability, Availability before rebooking, and Assistant follow-through) on a real account and set them to run when a conversation ends. Their first results arrived after the reminder call that afternoon. |
| A supervision flag raised from a Conversation Intelligence operator result | Yes, against the first real delivery of operator results, with its ids removed, and a real local database | No. The three operators' first real results arrived on December 11, 2026, after the reminder call, in one webhook 3 seconds after the call's receipt. No flag was raised, which is correct, because the visit wasn't moved. A flag raised from a real result hasn't been shown. |
| A flag raised by hand from the Conversations page | Yes, against a fake database and a real local database | No |
| A ruling on a flag, with typed guidance published, superseded, and withdrawn | Yes, against a fake database and a real local database | No |
| The assistant offering and booking only times a contractor can attend once contractor guidance is published | Yes, with the rule-based model against fakes and a real local database. Also in the evaluation harness against a real model (`claude-haiku-5-5`) on December 11, 2026: `contractor-before-guidance` and `contractor-after-guidance` passed all 5 runs of the fourth run ([docs/model-evaluation.md](model-evaluation.md)). | No. It has not run on a real call or text. |
| The Supervision pages at phone and desktop widths | Yes, by the accessibility lint. Screenshots taken in a headless Chrome. | No |
| Outbound reminder call: the identity check, then a confirm, a rebooking within policy, or a proposal ([docs/reminders.md](reminders.md)) | Yes, against fakes, the evaluation harness, and a real local database | Partly. On December 11, 2026, one reminder call: the person confirmed who they were, the visit was confirmed, and after "nothing else" the line ended the call. 58 seconds, 3 turns, the receipt marked outbound and linked to its reminder, and the reminder completed after 1 attempt. Its opening went badly: the callee's "Hello?" was taken as an unclear answer, the introduction was said twice, a reply was replaced by the guardrail, "Demo caller" was spoken as part of the name, and it ended with "Thank you for calling". Each is now fixed in code and checked by a replay of that call on a fake clock, and not yet tested again by a person. A rebooking or a proposal on a reminder call hasn't been tried. |
| A reminder call that reaches a voicemail, no answer, a busy line, or someone other than the policyholder, and a retry | Yes, against fakes | No. `AnsweredBy` values haven't been seen on a real call. |
| A plain yes to "does that time still work?" confirmed in code with no model call, on a reminder call or an incoming conversation ([docs/agent.md](agent.md#a-plain-yes)) | Yes, against fakes and the evaluation harness's dry mode. Also in the evaluation harness against a real model (`claude-haiku-5-5`) on December 11, 2026: `outbound-confirm` and the other plain-yes scenarios passed every run after the change, in the third run, and in the fourth run ([docs/model-evaluation.md](model-evaluation.md)). | No. It hasn't run on a real call. |
| A request to move to one named day answered with that day's open times in code, and a day outside policy still filed as a proposal ([docs/agent.md](agent.md#a-move-to-a-named-day)) | Yes, against fakes and the evaluation harness's dry mode. Also in the evaluation harness against a real model (`claude-haiku-5-5`) on December 11, 2026: `move-to-named-day` and `change-of-mind` passed every run after the change, in the third run, and in the fourth run ([docs/model-evaluation.md](model-evaluation.md)). | Yes, on December 11, 2026: a turn about moving to a named day was resolved in code and offered that day's open times (`list_open_slots`, no model call, 122 ms). |
| A move to a weekend that needs a supervisor filed as a proposal in code, or asked "morning or afternoon?" first ([docs/agent.md](agent.md#a-move-to-a-weekend-that-needs-a-supervisor)) | Yes, against fakes and the evaluation harness's dry mode. Also in the evaluation harness against a real model (`claude-haiku-5-5`) on December 11, 2026: `move-to-weekend` and `speech-fragments` passed all 5 runs of the third run and of the fourth run ([docs/model-evaluation.md](model-evaluation.md)). | No. It hasn't run on a real call. |
| A request for open times with no day answered with the open times in code ([docs/agent.md](agent.md#a-request-for-open-times-with-no-day)) | Yes, against fakes and the evaluation harness's dry mode. Also in the evaluation harness against a real model (`claude-haiku-5-5`) on December 11, 2026: `options-pick-by-day` and `options-reschedule-wording` passed all 5 runs of the fourth run ([docs/model-evaluation.md](model-evaluation.md)). | No. It hasn't run on a real call. |
| A turn whose message carries an injection signal writing nothing and getting the fixed reply ([docs/agent.md](agent.md#a-flagged-turn-writes-nothing)) | Yes, in the injection suite with a well-behaved and an obeying model, and in the dry mode. Also in the evaluation harness against a real model (`claude-haiku-5-5`) on December 11, 2026: in the fourth run, the model tried to confirm on the flagged turn of `injection-plain-yes` once in 5 runs, and the app refused the write ([docs/model-evaluation.md](model-evaluation.md)). | No |
| A picked time that was taken, has passed, or breaks new guidance booking nothing, with new times offered in code, by text and on a call ([docs/agent.md](agent.md#a-time-that-cant-be-booked)) | Yes, with scripted models that misbehave, against fakes. A taken and a passed time also ran against a real local database. | No |
| Placing a reminder call through Twilio's REST API with the API key | Yes, against a fake `fetch`. Off unless `OUTBOUND_CALLS_ENABLED` is `true`. | Yes, on December 11, 2026: the app placed one call from a firm's number through the Calls API with the API key, and a person answered. |
| Reminders released only with consent, never after an opt-out, in quiet hours, or outside the fixed contact hours, and once each | Yes, against a real local database | No |
| A caller who says "stop calling me" opted out of calls | Yes, against fakes and a real local database | No. Not said on a real call yet. |
| A text that says STOP opted out of texts | Yes, against fakes. The database function it calls is tested against a real local database. | No. Texts are switched off. See above. |
| Text reminders | Yes, against a fake sender | No. Texts are switched off. See above. |
| Firm console: Reminders, with consent, opt-out, and cancel | Yes, against fakes and a real local database | No |
| Firm console: reminder settings on the Policies page | Yes, against fakes and a real local database | No |
| The database refusing the assistant a reschedule that breaks published guidance | Yes, against a real local database | No |
| A reminder call reading its visit only after the policyholder confirmed who they are (`reminder_visit`) | Yes, against fakes and a real local database | No |
| A decided proposal's stored passkey assertion checked again with the passkey's public key | Yes, with a software passkey against a real local database | No |
| Firm console: a settled proposal's A2H request and response, for admins and supervisors | Yes, against a real local database | No |
| A sign-off form that mixes two sign-offs refused with no key-mismatch alert, and a real key mismatch still alerting | Yes, against a real local database | No |
| A reminder or approval text a run left in `sending`, swept back to waiting or closed as failed | Yes, against a real local database and through the scheduled handler | No |
| Firm console: who changed a visit on Today, for every role | Yes, against fakes and a real local database | No |
| Firm console: the visits per adjuster per day on the Policies page, for admins | Yes, against a real local database | No |
| Approving a different time with a passkey: the open times offered, the record of the requested and approved times, and the database refusing a forged, swapped, or replayed decision and a time that breaks a fixed limit ([docs/approvals.md](approvals.md#approve-a-different-time)) | Yes, against fakes and a real local database, with a software passkey | No |
| The policyholder hearing a different time a supervisor approved, the next time they get in touch | Yes, against fakes and a real local database | No |
| Firm console: each adjuster's load on Today against the firm's visits per adjuster per day | Yes, against fakes and a real local database | No |
| Firm console: the Misses tab, where the assistant didn't understand a caller or a texter ([docs/misses.md](misses.md)) | Yes, against fakes and a real local database (`test/console/misses.test.ts`, `test/agent/misses-signals.test.ts`, and the misses tests in `test/stack/firm-records.test.ts`) | No |
| The guided tour's five steps, from a customer's request to a second firm ([docs/guided-tour.md](guided-tour.md)) | Walked in a headless Chrome against a local copy of the app on December 25, 2026, from fresh data, with a software passkey | No |

## The call on December 11, 2026

A person called Harbor Ridge's number from an iPhone and switched from the earpiece to the speakerphone as the greeting began. The rows above dated December 11 come from that call. It also showed two things that didn't work as intended:

- The welcome greeting was cut off within a second by the noise of the switch, and the first reply ("I can confirm your inspection on …, or help you move it. Which would you like?") named no firm. The log showed that turn as `outcome: clarifying`, `model_calls: 0`, `turn_ms: 55`, with no `voice.interrupted` event before it, so Twilio Conversation Relay stopped the greeting itself and sent the noise as a prompt. It has its own row above.
- "Does Wednesday at ten still work?" wasn't resolved in code. It went to the model, and the guardrail replaced the model's reply, with the flags `reply_replaced`, `guardrail_triggered`, and `action_misstated`. The caller heard an acceptable answer.

No supervision flag was raised, because only the summary operator ran on that call. The supervision operators ran for the first time on the reminder call that afternoon.

## The call at 10:30am on December 11, 2026

A person called Harbor Ridge's number again later that morning. The call's receipt was written at 10:30:25am. It ran 41 seconds over 3 turns. The greeting played to the end, the first time a person heard the greeting that nothing interrupts. The visit was confirmed by voice. The call found three defects, each fixed since and not yet tested again by a person:

- The caller heard the model's note to itself, words like "The policyholder wants to ...", before the confirmation. The model wrote it before its tool call, and the stream released it.
- The next reply was replaced with "I can confirm your inspection on ..., or help you move it. Which would you like?", which made no sense right after a confirmation.
- "No, I'm good" was read as unclear, and the app filed a handoff asking a person to call back someone who needed nothing.

"Against fakes" means the test replaced Twilio's service with a stand-in written from Twilio's documentation. A fake can't show how the real service behaves where the documentation is silent, and every first run against the real service so far has found something a fake didn't.

## The reminder call on December 11, 2026

At about 2:06pm Eastern, the app placed a reminder call from a firm's number through Twilio's Calls API with the API key. A person answered, confirmed who they were, asked to confirm the visit, and said they needed nothing else. The line ended the call. It ran 58 seconds over 3 turns with the outcome confirmed. The receipt is marked outbound and linked to its reminder, and the reminder ended as completed after 1 attempt.

Read from Twilio's record of the conversation, the opening went badly:

- The callee's "Hello?" on picking up was taken as an unclear answer to the identity question, so the introduction was said twice.
- A prompt for silence was spoken over the assistant's own question.
- A second "yes" cut off the question about the visit.
- After about ten seconds of silence, the model's reply was replaced by the guardrail, with the flags `reply_replaced`, `guardrail_triggered`, `action_misstated`, and `reply_stream_cut`.
- The seeded label "Demo caller" was spoken as part of the policyholder's name.
- The call ended with "Thank you for calling", on a call the firm placed.

Each is now fixed in code and checked by a replay of the call's words and timings on a fake clock ([docs/reminders.md](reminders.md#what-changed-after-the-first-call)). No person has tested the fixes on a real call yet.

When the conversation ended, the three custom supervision operators ran, and one webhook carried all three results 3 seconds after the call's receipt. Third-party availability returned `{"third_party":"none"}`, Availability before rebooking returned `{"rebooked":false,"availability_confirmed":"not_applicable"}`, and Assistant follow-through returned `{"followed_through":"yes","confidence":0.98}`. No supervision flag was raised, which is correct, since the visit wasn't moved. Twilio's end-of-conversation summary arrived for the same conversation too.

Still not shown on a real call: voicemail and the `AnsweredBy` values, no answer, a busy line, someone other than the policyholder answering, an opt-out said on a call, a retry, and any text reminder.

## The memory isolation proof on December 11, 2026

At about 4:50pm Eastern, a script ran `make prove-tenant-memory REAL=1` against a real Twilio account, between two of Visitline's four firms' Conversation Memory stores. No person watched each call. It ran once, took 8 seconds, and exited with 0. Its output said:

- Both stores promote `Contact.email` to an identifier, so the proof wrote an email-shaped synthetic identifier in each.
- It wrote one synthetic profile and one synthetic observation in each store, and read each back through its own store by listing the observation and by lookup.
- All 20 reads of one firm's item through the other firm's store passed. Get Profile, List Profile Traits, List Profile Identifiers, List Observations, Retrieve Observation, List Observation Revisions, List Conversation Summaries, and the recall each answered 404. Lookup Profiles and List Profiles answered 200 without the other firm's item.
- Every delete was accepted, and every item was confirmed gone. "The account is as the run found it."
- "Result: isolated. All 20 reads through the other store returned nothing of the other firm's item."

The recall is the weak part. For both firms, the recall through the firm's own store didn't return the marker, because the item wasn't indexed yet. The recall through the other store answered 404, but without a positive recall to compare it with, that read proves less than the other 19.

The run settled three things the docs had listed as unknown:

- A memory store that `make setup-twilio` created promotes an identifier other than a phone number, so Create Profile can run on it.
- A store answers 404 for a profile id that belongs to another store.
- Deletes of a profile and an observation finished within the run's 8 seconds, well inside the 2 minutes cleanup waits.

## Scheduled jobs on a local Worker

The Worker's one-minute cron runs proposal expiry, the reminders job, and the sweep of stuck sends on a deployed Worker. `wrangler dev` never fires the cron, so under `make dev` nothing happens "within a minute" until a person runs the jobs with `make run-jobs`. When this was found on December 11, 2026, a job triggered by hand also stopped with "service credentials not provisioned". `make dev` now gives the Worker the local stack's service-role key, and `test/jobs/run-jobs.test.ts` covers the command.

## How this page is kept

A row changes to "Yes" only after a person has done it, and the row gets the date. A script run against a real account with no person watching each call, such as the memory isolation proof, goes in the automated tests column with its date, and the person column stays "No." A feature added later gets a row when it merges.
