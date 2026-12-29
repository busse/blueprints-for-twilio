# Firm console

The firm console at `/console` is where a claims firm's staff see their day, decide requests that need approval, follow up on handoffs, and review what the automated scheduling assistant did. It's server-rendered, and it lives in `src/console/`. Its only JavaScript is one same-origin script for passkey sign-off ([docs/approvals.md](approvals.md)). Signing in lands staff on `/console`, unless the sign-in link carries a safe `next` path. The front page (`/`) goes there too.

Every read and every write runs on the signed-in person's own session, so the database's row-level security decides which rows a page gets, and the audited functions decide which changes go through. The console hides the controls a role can't use. It never refuses a change on its own: an action posted without its button goes to the database, and the page shows the database's refusal.

On a screen up to 48rem wide, the navigation folds behind a menu button, and links to Approvals and Handoffs stay beside it with their counts. The menu is a native `details` element, so it works by keyboard and without JavaScript.

All data in the app is synthetic. [docs/guided-tour.md](guided-tour.md) walks through the console in five steps.

## The menu

The menu has eight pages. The line under each name says what the page shows, and a blueprint's page says so again at the top, where a phone shows it with the menu closed.

| Page | The line under it | Blueprint |
|---|---|---|
| Today | The day at a glance | |
| Approvals | Human approval | [human-approval-over-a2h](../blueprints/human-approval-over-a2h/README.md) |
| Handoffs | Questions for a person | |
| Conversations | Agent Connect | [agent-connect-on-workers](../blueprints/agent-connect-on-workers/README.md) |
| Supervision | Supervision loop | [supervision-loop](../blueprints/supervision-loop/README.md) |
| Reminders | Outbound reminders | [outbound-reminders](../blueprints/outbound-reminders/README.md) |
| Policies | The assistant's limits | |
| Ledger | Per-conversation receipts | [per-conversation-receipts](../blueprints/per-conversation-receipts/README.md) |

The box above the menu names the firm and says it's one of four. That's the [multi-tenant-agent-connect](../blueprints/multi-tenant-agent-connect/README.md) blueprint. Adjusters and viewers don't get the Ledger, and they get Guidance in place of Supervision.

## Pages

The Today page below is what a supervisor sees first: the day's figures, then what needs a person, soonest deadline first.

![The firm console's Today page for Harbor Ridge Adjusting, signed in as a supervisor, with the day's figures and a Needs a person list of two approvals and two handoffs, one of them from a number not on file.](images/console-today.png)

| Page | Route | What it shows |
|---|---|---|
| Today | `/console` | Figures for the day, what needs a person (approvals with the soonest deadline first, then open handoffs), each adjuster's load for today and the next working day, and the inspections for those two days, grouped by adjuster, each with its status and latest change |
| Approvals | `/console/approvals` | Proposals waiting for a decision, soonest deadline first. Selecting one opens its detail. |
| Approval detail | `/console/approvals/:id` | The claim and policyholder, the current and requested times, the rule that triggered it, the evidence recorded with it, the recommendation, who filed it, its deadline, what happens if nobody decides, and the **Approve proposal** and **Decline proposal** buttons, plus **Approve a different time** on a request to move. Once a different time is approved, it shows **Approved instead** beside **Requested**. |
| Approve a different time | `/console/approvals/:id/alternative` | Up to 6 open times for the inspection, from the same search the assistant uses and checked by the database, with **Approve this time**. [docs/approvals.md](approvals.md#approve-a-different-time) explains which times qualify. |
| Different time sign-off | `/console/approvals/:id/alternative/sign` | The requested time, the time being approved, and **Approve this time with passkey** |
| Approval history | `/console/approvals?view=history` | Decided and expired proposals, and pending ones past their deadline |
| Sign-off | `/console/approvals/:id/:decision/sign` | Shown after **Approve proposal** or **Decline proposal**: the decision being signed and **Approve proposal with passkey** or **Decline proposal with passkey**. It explains itself when scripts or passkeys aren't available. |
| Passkeys and texts | `/console/approvals/passkeys` | The reader's own passkeys with **Add a passkey** and **Remove passkey**, every passkey in the firm for an admin, and the reader's number and choice for approval texts |
| Handoffs | `/console/handoffs` | Open, claimed, and closed handoffs in tabs, including texts and calls from numbers that aren't on file, with **Claim handoff** and **Close handoff** |
| Conversations | `/console/conversations` | What the app recorded about each conversation in the last 30 days: channel, when, outcome, turns, tools used, estimated cost, and whether a person was needed. Admins also see the Twilio conversations recorded for the firm, and admins and supervisors see Twilio Conversation Intelligence results. Admins, supervisors, and adjusters can raise a flag about a conversation with **Raise flag**. |
| Misses, a tab of Conversations | `/console/conversations/misses` | Where the assistant didn't understand a caller or a texter, by kind and by day for a date range, with links to each conversation and handoff. Only admins and supervisors open it ([docs/misses.md](misses.md)). |
| Supervision | `/console/supervision` | Flags waiting for a ruling, most severe first, then ruled flags. Only admins and supervisors open it. Other roles see Guidance in the navigation instead. |
| Flag detail | `/console/supervision/flags/:id` | What the operators reported (fixed values only), the inspection as it is now, the policyholder's receipts, changes, proposals, and handoffs around the flag, the summaries Twilio Conversation Intelligence sent, the rulings so far, and the ruling form with **Record ruling**. It says there's no transcript. |
| Guidance | `/console/supervision/guidance` | The firm's active guidance and every version, with who published it, the flag it came from, the staff note, and **Withdraw guidance** for admins and supervisors |
| Reminders | `/console/reminders` | Reminder calls and texts the assistant starts, in tabs for waiting, done, and skipped, each with its reason and attempts, plus every policyholder's consent for calls and texts. Admins, supervisors, and adjusters get **Record consent**, **Record opt-out**, and **Cancel reminder**. [docs/reminders.md](reminders.md) explains the rules. |
| Policies | `/console/policies` | The firm's settings in plain language, with one sentence on what each means for the assistant. The four person-only topics are shown as fixed. It also shows the reminder settings and the visits per adjuster per day. Admins get a form for the editable settings, another for the reminder settings, and a third for the visits per adjuster per day (1 to 12, through `firm_daily_visits_update`, with an audit row). |
| Ledger | `/console/ledger` | The cost report as figure cards and one table by outcome, every amount labeled as an estimate at list prices, both figures for cost per saved inspection, what receipts leave out, and a link to the method page |
| How cost estimates work | `/console/ledger/method` | The method, the comparison with a real account, and the full price list with sources and dates |

Times show in the firm's time zone, as December 14, 2026 and 2:00pm. Every status has a text label as well as a color.

## Where each figure comes from

| Figure | Source |
|---|---|
| Inspections today | Inspections in `appointments` that start today in the firm's time zone and aren't cancelled |
| Confirmed | Of those, the ones whose status is confirmed or completed |
| Rebooked by the assistant | Distinct appointments with a receipt whose outcome is `rescheduled` in the last 7 days |
| Waiting on a person | Pending proposals still before their deadline, plus handoffs with status open |
| A visit's latest change | `appointment_changes`, so every role that may see the visit sees who or what changed it and when, in the last 7 days. The audit trail itself stays readable by admins only, and the page never shows an audit row's detail. |
| Navigation counts | Head counts on `proposals` (pending and before the deadline) and `handoffs` (open) |
| Conversations | `receipts` grouped by the rule in `src/domain/outcomes.ts`: one policyholder, one channel, each receipt within 24 hours of the one before. Turns are receipts, tools used is the sum of `tool_calls`, and cost is the sum of `estimated_cost_micro_usd`. Each turn shows the model's time and call count, the tools' time, the topic check's time, and the time to the first token from `model_ms`, `model_calls`, `tool_ms`, `classifier_ms`, and `first_token_ms` where the receipt has them, and its total model latency otherwise. |
| Outcome | The outcome of the conversation's last receipt that changed something, or of its last receipt when none did. A call that ended early (`abandoned`) shows as "Call ended early", and it never hides an earlier receipt's outcome. |
| Person needed | A receipt in the conversation with the outcome `handed_to_person`, or `proposal_created`, which shows as a supervisor deciding. Receipts and handoffs carry no conversation id, so the page links a handoff to the policyholder, never to one conversation: it says when the policyholder has a handoff nobody has closed. |
| Ledger figures | `cost_report` |
| Cost per saved inspection | `cost_per_saved_inspection_micro_usd`: the cost of the conversations that saved an inspection, divided by the inspections saved |
| Cost per saved inspection, fully loaded | `fully_loaded_cost_per_saved_inspection_micro_usd`: the cost of every conversation in the range, divided by the inspections saved |

## Who can do what

The database enforces every row here. The console follows `src/domain/roles.ts` to decide which controls to show.

| Action | Admin | Supervisor | Adjuster | Viewer | Agent account |
|---|---|---|---|---|---|
| Open the console | Yes | Yes | Yes | Yes | No |
| Read Today, Approvals, Handoffs, Conversations, and Policies | Yes | Yes | Yes | Yes | No |
| See who changed a visit on Today | Yes | Yes | Yes | Yes | No |
| Read a settled proposal's A2H request and response | Yes | Yes | No | No | No |
| Read Twilio conversation records | Yes | No | No | No | No |
| Read Conversation Intelligence results | Yes | Yes | No | No | No |
| Read the Ledger | Yes | Yes | No | No | No |
| Read misses | Yes | Yes | No | No | No |
| Confirm or complete an inspection from Today | Yes | Yes | Yes | No | No |
| Approve or decline a proposal, with a passkey | Yes, unless they filed it | Yes, unless they filed it | No | No | No |
| Add a passkey and turn on approval texts | Yes | Yes | No | No | No |
| Remove a passkey | Their own and any in the firm | Their own | No | No | No |
| Claim or close a handoff | Yes | Yes | Yes | No | No |
| Change the firm's settings | Yes | No | No | No | No |
| Change the visits per adjuster per day | Yes | No | No | No | No |
| Raise a flag about a conversation | Yes | Yes | Yes | No | No |
| Read flags and rulings | Yes | Yes | Their own raised flags, through the database only | No | No |
| Rule on a flag and publish or withdraw guidance | Yes, unless they raised the flag | Yes, unless they raised the flag | No | No | No |
| Change the reminder settings | Yes | No | No | No | No |
| Read guidance | Yes | Yes | Yes | Yes | The kind and parameters only, never the staff note |

The console has no cancel button. A visit is cancelled when a supervisor approves a request to cancel it.

## How refusals read

Each audited function's error code becomes one message, written with no contractions.

| Database answer | What the page says |
|---|---|
| `42501` with the hint `own_proposal` | You filed this proposal, so another supervisor or an admin must decide it |
| `42501` with the hint `own_flag` | You raised this flag, so another supervisor or an admin must rule on it |
| `VL008` | The flag already has that ruling in force |
| `VL017` | Another person ruled on the flag after this page was opened, or the reader already did, so the ruling wasn't saved |
| `42501` with the hint `passkey_required`, `passkey_missing`, or `assertion_invalid` | The firm decides with a passkey, the reader has none yet, or the passkey couldn't be verified, and what to do next |
| `VL005`, `VL006`, or `VL007` | The sign-off expired or was already used, the passkey's counter went backwards, or too many sign-offs were started and not finished |
| `42501` with the hint `attestation_mismatch` | Sign-off is set up wrongly on the server and the passkey was fine. The Worker's log has the reason code. |
| `42501` | The role can't take this action, and who can |
| `VL003` | The proposal was already decided or has expired, the handoff was already claimed or closed, or the guidance was already replaced or withdrawn |
| `VL015` | The inspection changed after the proposal was filed, so it can only be declined |
| `P0001` naming an inactive adjuster | The requested adjuster is no longer active, so decline the proposal instead |
| `VL002` or `23P01` | The adjuster already has an appointment at that time |
| `23514` | The fixed limit or the range the named constraint holds, such as the four person-only topics or opening before closing |
| `P0002` | A not-found page, the same for a row in another firm |

## What isn't built yet

The console's missing features, such as stored transcripts and renaming a passkey, are in the one list of what isn't built, in [docs/guided-tour.md](guided-tour.md#what-isnt-built).

## Database changes the console would need

None of these are made. The console shows only what the current database supports. Policy drafts and versions are in the list of [what isn't built](guided-tour.md#what-isnt-built).

| Change | What it would allow |
|---|---|
| A conversation id on `receipts` and on `handoffs` | Linking a handoff and a Twilio conversation to the conversation it came from. Today the page can only say that the policyholder has an unclosed handoff. |
| Tool names on `receipts` | Which tools a conversation used, where the page shows a count now |

## Run the tests

The unit tests in `test/console/` need no database. They build every view model from fixture rows and render every page through the console router with a fake Supabase client that answers as row-level security would for one signed-in member, with the audited functions' error codes.

```sh
npm test
```

They check the view models, the pages for each role (actions shown and hidden, the fixed labels, the passkey and transcript notices), each refusal's message and status with the hidden action posted anyway, that no page shows another firm's rows, an accessibility lint of every page (one main landmark, headings in order, a label for every control, alt text, header scopes, unique ids), and the product copy rules on every page's text.

`test/console/page-set.test.ts` checks which of the eight pages each role gets, the line under each name, and that the pages an earlier version had are gone. `test/stack/firm-records.test.ts` runs the guidance check, the change history, misses, and the firm setup functions against the local stack.

`test/console/stack.test.ts` runs the console against a freshly seeded local stack through the real sign-in route. It checks that every person lands on the console, that each page returns 200 or the role's refusal, and that no page shows another firm's names, claim numbers, or phone numbers. It turns on session sign-off for each firm for its own run, since it checks that path, and removes the setting afterwards. In Harbor Ridge it then refuses a proposal's filer, has a supervisor approve a seeded proposal and checks the appointment moved, has an admin change a setting and fail to remove a person-only topic, and claims and closes a handoff. `scripts/run-stack-tests.sh` runs it after the routes suite, so `npm run test:stack` includes it. It skips itself when the stack's URL and keys aren't set, and refuses a database without the test database marker. To run it alone on the test stack, after `npm run test:stack` has reset and seeded it:

```sh
SUPABASE_STACK=test scripts/stack-env.sh npx vitest run test/console/stack.test.ts
```

The accessibility lint reads markup only. Contrast was chosen to meet WCAG AA, and keyboard focus has a visible outline, but neither is checked automatically.

## Files

| File | Contents |
|---|---|
| `src/console/router.tsx` | The Hono sub-app and its routes |
| `src/console/data.ts` | The reads, one table each, on the signed-in session |
| `src/console/changes.ts` | Who or what changed each visit |
| `src/console/view-models.ts` | Pure functions from rows to page models |
| `src/console/writes.ts` | The writes through the audited functions, and the message for each refusal |
| `src/console/policy-form.ts` | Reading the Policies form |
| `src/console/layout.tsx` and `src/console/pages/` | The shell, the navigation, and the pages |
| `src/console/styles.ts` | The stylesheet, served at `/console/console.css` |
| `src/console/supervision/` | The Supervision section's reads, view models, writes, pages, and routes ([docs/supervision.md](supervision.md)) |
| `src/console/misses/` | The Misses tab's read, view model, page, and route ([docs/misses.md](misses.md)) |
| `src/console/passkey-script.ts` | The one script, served at `/console/passkey.js`, which runs the passkey ceremony |
