# Changelog

This file lists what each change added to Blueprints for Twilio and Visitline, newest first. Dates are when each change merged, in Coordinated Universal Time.

## December 29, 2026

- Open the home page with building with the AI tool you already use, and put the prompt above the blueprints. Show the platform blueprint, Cloudflare Workers, apart from the five patterns, on the home page, in the list, and in the menu. Tell what a real bill taught us about cost.
- Add a page, From blueprint to production, that gathers what's left to do before customers use one, and an order to do it in.
- Say how long two timed runs with a coding tool took, and what they can't tell you.
- Say that the separate repositories for the first four blueprints are planned and don't exist yet.
- Link the main pages from the header, label upcoming releases in the menu and at the top of their pages, and make wide pictures, tables, and code easier to read on a phone.
- Make the receipts blueprint easier to move into another project. The outcomes are in one small file, the report says "success" where it said "saved appointment", and a project without Conversation Orchestrator passes one option instead of removing it by hand. If your code reads the report, four names changed, and the blueprint's changelog lists them.
- Give each blueprint its own version number, changelog, and tag. Outbound reminders and per-conversation receipts are 0.2.0, because each needs something from you when you update.
- Stop a reminder call from acting on an answer the customer didn't mean as a choice. "One second, please" used to book the second open time, and "That's not a good time" confirmed the visit. The call now acts at once only on a plain answer. It reads any other choice back, and books or confirms only after a yes. It also understands more answers, such as "1:00 PM" and "number two", lets the customer keep the visit, and stops after three answers it can't read.
- Read open times on a reminder call as options, such as "The first option is Wednesday, December 30 at 9:00am". The call used to say that the engineer "can come on the first", which sounds like a date.
- Stop two reminder messages from promising that a person will call, because the blueprint doesn't tell anyone to. They now ask the customer to call `CALL_BACK_NUMBER`.
- Read out a number you set when the reminders blueprint asks for a call back. Its three messages said "this number", and the blueprint can't answer a call. If you've deployed it, set `CALL_BACK_NUMBER` as a Worker secret, in a form such as `+15555550108`, because calls now stay off until you do.
- Give the sample people in five blueprints familiar names that are easy to say aloud, such as Kate Parker and Mark Becker. The local sign-in addresses and passwords that use a person's name changed with them. If you set up one of the four that use Supabase before this change, run `make db-reset` there to load the new names. It deletes whatever else is in that blueprint's local database.
- Call outbound reminders and the supervision loop upcoming releases, where the pages said "Not ready yet", and say what each pattern already does in Visitline.
- Cut the line from the home page's film, captions, and transcript that said the blueprints snap together.

## December 28, 2026

- Say on the home page that the six blueprints were cut from Visitline and don't plug into each other, and what "Not ready yet" means. Take out test totals that had gone out of date, and name all three reminder messages that ask for a call back.
- Save the receipts meter's figures between texts, in D1. Two overlapping texts both count, unless one of them has already ended the conversation, and then the other is refused with an error. Also, a conversation that was already open when metering began gets a partial receipt. If you have a receipts table from before this change, apply `migrations/0003_unknown_figures.sql`, which allows an unknown figure in three more columns and keeps your receipts.
- Add a guide to using the receipts blueprint in your own project: what to copy, what to change, how to keep the meter's figures between texts, and which tests to bring. An AI coding tool moved the pattern into a made-up project, and the guide covers what it had to work out.
- Open every blueprint's README, `AGENTS.md`, and page with what to know before you use it, such as the receipts blueprint not being connected to a live agent yet. Until now, only deeper pages said these things, or only the code showed them.
- Correct statements that all six blueprints include the Agent Connect SDK. Three do. Also correct what the human approval blueprint's database checks itself, and complete the start steps in `/llms.txt`.
- Give the command that downloads the code in every blueprint, and put `make reset` in the receipts quick start, so its totals match the ones on the page.
- Give shared links a new picture and each page's title the project's name.
- Correct the README, the receipts blueprint, and the Ledger page: Visitline writes one receipt for each phone call and one for each text turn. They said one for each turn.
- Open the site's home page with what each blueprint lets you do, and put what's been tested in a box beside the text. The README opens the same way, and both name who made the project.
- Name the Bussetech Software Studio as the maker on the site, in Visitline, and in the README, and add a short film to the home page.
- Help a developer pick up a blueprint with an AI coding tool: tools beside or under every page's title, a Build with AI page with prompts, a Markdown copy of every page, `/llms.txt`, and an `AGENTS.md` for the whole repository.
- Give each page a shorter description, a picture for shared links, and structured data for search engines.
- Retake the console pictures, some of which still showed pages an earlier change removed.

## December 25, 2026

- Cut Visitline's console to eight pages, and say under each name which blueprint it shows. Storm rescheduling, contractor links, the adjusters' day, firm setup, the service operator's page, and the older pages the console replaced are gone, along with the database functions only they used. Misses is now a tab of Conversations.
- Replace the demo's seven scenarios with one guided tour of five steps ([docs/guided-tour.md](docs/guided-tour.md)). It needs no phone and no Twilio account.
- Run the human approval blueprint without Docker on a Mac with Apple silicon, with `make db-start-direct`.
- Show a supervisor everything they approve in the human approval blueprint: the visit's end time, every piece of evidence, and who filed the request. A supervisor of two businesses can switch between them.
- Refuse a time that has passed in the human approval blueprint, and end a request's deadline no later than the time it asks for. An overdue request no longer blocks a new one.
- Ask again, in the human approval blueprint, unless it knows every phrase in a customer's message. "Thursday at 2pm does not work for me" used to move the visit to Thursday.
- Give a person a separate passkey for each business in the human approval blueprint. The second one used to replace the first on the same device.
- Correct pages that disagreed about which calls and tests have happened, and say how to report a security problem privately.
- Make sign-in work through an HTTPS tunnel in the human approval blueprint, with `make dev APP_ORIGIN=https://<your-address>`. Every post used to be refused.
- Record a person's first approval with a real passkey in the human approval blueprint.
- Refuse to move a visit to a time that has passed, and end a request's deadline no later than the time it asks for. A supervisor could approve a time after it had passed.
- Record what three real calls on December 24, 2026 showed: Agent Connect SDK 2.8.0 on a real account, the status callback's signature and order, two faults that are fixed, and that Twilio can record a Conversation Relay call.
- Fold the console's navigation behind one menu button on a phone, with the approvals and handoffs counts beside it. The page's own content, and the result of a decision, now start on the first screen.
- Give two call tests that run on real timers more room, so a slow machine doesn't fail them.
- Answer a question about the inspection's own time in code, and ask before confirming. Asking no longer confirms the visit.
- Introduce the assistant once when the caller heard the whole greeting.
- Finish the seed and the reset when the gateway gives one bad answer, without adding a row twice.
- Start the first release with four blueprints. Outbound reminders and the supervision loop are marked as not ready yet, and the split pushes only the four. Each generated repository has a description that starts with "For Twilio:".
- Revoke direct table writes from the API roles, so a write is refused on Supabase projects whose defaults grant them too. Row-level security already blocked those writes.

## December 24, 2026

- Run the working database without Docker on a Mac with Apple silicon. `make db-start-direct` runs Postgres, PostgREST, and Supabase Auth as ordinary programs on the working stack's ports, and `make dev`, `make seed`, `make migrate`, and `make demo-reset` use it while it's running. Docker stays the default, and the automated stack suites still need it.
- Say in the local reminder steps why a fresh seed may list no reminder, and how to raise the lead time for a test.
- Move to Twilio Agent Connect 2.8.0. The multi-tenant write-up says when to use the SDK's own multi-tenant server and when to use the blueprint. The real calls so far ran on 2.7.0.
- Give each step of the deploy workflow only the secrets it uses. The steps that install packages and run the tests get none.
- Refuse `INSERT OR REPLACE` on a stored receipt in the per-conversation receipts blueprint, and call a total with a partial receipt incomplete.
- Refuse an approval when the visit changed since the request. Declining still works. A proposal past its deadline no longer blocks a new one, and a passkey decision keeps the nonce that's needed to check it again later.
- Recover from a database error during a reminder run or a reminder call. One reminder the database can't record no longer stops the others, and a caller hears that the call can't finish.
- Stop reading a cancellation or "Yes?" as a yes on a reminder call. A message that mentions canceling never confirms a visit, and a first "Yes?" gets the question again.
- Send the reply when Twilio retries a failed text, in the Workers and multi-tenant blueprints.
- Answer a question about an offered time instead of booking it. "Is the first one good?" used to move the visit at once.

## December 11, 2026

- Record the memory isolation proof's one run on a real account, by a script, on December 11, 2026, and polish the pictures. The proof found two firms' Conversation Memory stores isolated, with a weaker recall check, and the tables of what has run gain a status for a run by a script. Arrow labels no longer sit on a region's dashed border in any picture, and the Today and decided proposal screenshots are retaken.
- Draw every picture from one script. `scripts/diagrams/` draws each diagram in one visual language, where a person, a Twilio product, our own code, a database, another service, and a firm boundary each have their own shape, readable in light and dark. `npm run diagrams` regenerates them, and `npm run diagrams -- --check` reports drift. New pictures show the whole demo, the life of a call and of a reminder call, what one turn decides in code and what it asks a model, and where each dollar of a call went. Each blueprint gets a picture that teaches its idea beside a redrawn architecture picture, and the docs gain screenshots of the firm console from seeded fictional data.
- Add a proof that two firms' Twilio Conversation Memory stores are isolated on a real account. `make prove-tenant-memory`, in Visitline and in the multi-tenant blueprint, writes one synthetic profile and one synthetic observation in each store, tries every read the Conversation Memory API offers through the other store, then deletes what it wrote and checks each item is gone. It's a dry run unless `REAL=1` is set. A script ran Visitline's proof once on a real account on December 11, 2026, and found the stores isolated, with a weaker recall check ([docs/testing-status.md](docs/testing-status.md#the-memory-isolation-proof-on-december-11-2026)).
- Bring Twilio resource names in line on `make update-webhooks`. When a firm's slug or `PROJECT_NAME` changes, the update renames the Conversation Intelligence configuration, each firm's Conversation Memory store, and each Conversation Configuration to what a fresh setup would create, and `make twilio-status` shows whether each name matches. It's tested against a fake Twilio API only.
- Open a reminder call in one breath, and make sure the visit question is heard. The fixes follow the first real reminder call: one short opening, a pickup "Hello?" dropped while the opening plays, a silence check that starts when the assistant stops speaking, one answer for a repeated yes, a visit question that must be heard, and a closing that says goodbye from the firm. A replay of that call's words and timings on a fake clock checks each one. The outbound reminders blueprint gets the same opening fixes.
- Make the test suites pass at any hour and run one stack suite at a time. `npm run test:stack` takes a lock on the shared test stack, so a second run waits instead of wiping the first run's data. `npm run test:any-hour` runs every suite that reads the clock under six time zones and clock times, and CI runs it.
- Make the docs, the blueprints, and the site agree with each other and with what has run. Texts are described as built, tested automatically, and left to you to switch on with your own carrier registration. Features the demo doesn't have are listed once, in `docs/demo-scenarios.md`. The README and the site's home page open with the same two paragraphs, and a test keeps them equal. It also records the first real reminder call, with the problems in its opening, and the supervision operators' first real results, and adds this changelog.
- Price custom language operators, store every operator result, and run the scheduled jobs locally. Price list version 2026-12-12 adds Twilio's custom operator prices, input and output apart, and each stored result records whether its operator is Twilio-authored or custom and why. Each operator result in a webhook is now its own row. `make run-jobs` runs the Worker's scheduled jobs once against `make dev`, which now gives the Worker the local stack's service-role key. The tests read the first real delivery of operator results, with its ids removed.
- Add a Misses page that counts where the assistant didn't understand. Admins and supervisors see misses by kind and by day, with links to each conversation and handoff, from signals stored beside each receipt. It's the first slice of a planned bounded learning loop ([docs/misses.md](docs/misses.md)).
- Approve a different time, and show adjuster load on Today. A supervisor can approve an open time other than the one the policyholder asked for, signed with a passkey bound to that time, and the policyholder hears the approved time the next time they get in touch. The database locks the adjuster's day while a decision is open and refuses an adjuster who's no longer active. Today shows each adjuster's booked visits against the firm's visits per adjuster per day.
- Give agent accounts unpublished passwords on a public database. With `PUBLIC_DATABASE` on, the seed and every deploy give each firm's agent account a new random password, and a cap limits how many rows each firm can add to each firm-scoped table. Locally, nothing changes. The docs list what a published staff sign-in can do on the database API.
- Keep local data. `make migrate` applies migrations in place, `make seed` adds only what's missing and deletes nothing, and the automated stack suites run on a separate test stack with `npm run test:stack`. `make demo-reset` is the one command that wipes the firms' data, and it asks first. Local overrides, such as the phone number you call from, survive a seed and a reset.
- Get the hosted demo ready to deploy, with limits for a public phone line. It adds a public demo page, limits and a scheduled reset for a public demo line, and a deploy workflow that runs only when a person starts it and a repository variable turns it on. Nothing was deployed, and the live demo is planned and isn't running.
- Walk the demo's seven scenarios and add a contractor's view. `docs/demo-scenarios.md` walks each scenario with what works today, the firm console gains a Contractors page, and a contractor reads their own visits through a link that expires. Seeded proposals waiting for a decision get a deadline a day out, so every scenario is reachable at any hour.
- Reconcile receipts with a real two-day bill and measure operator cost. Receipts were compared with a real account's usage records for December 10 and 11, 2026. Twilio Conversation Intelligence characters are measured from each result after a conversation ends and shown beside the ledger's estimate, and `make usage-report STORE=1` stores a daily reconciliation.
- Follow Twilio's trademark guidelines on the site and README. The header, the footer, and the README carry the non-affiliation notice and the trademark rights notice, and the home page, getting started, and the README open with who they're for.
- Name each blueprint's pattern lines and what has run on Twilio. Each blueprint's README and write-up list the files and lines that are the pattern itself, with a count a test checks, and a table of what has run against real Twilio. Each blueprint also has an architecture diagram, and the site has one for how the blueprints fit together. The project adopted the Contributor Covenant 2.1 code of conduct.
- Generate a standalone repository for each blueprint. A script writes a standalone tree for each folder in `blueprints/`, and a workflow can push each one to its own repository. The workflow is switched off until those repositories exist ([docs/publishing.md](docs/publishing.md)).
- Blueprints for Twilio and Visitline, the working demo they were cut from: the six blueprints in `blueprints/`, the blueprint template, Visitline's app, database, seed, and tests, and the documentation site in `site/`.
