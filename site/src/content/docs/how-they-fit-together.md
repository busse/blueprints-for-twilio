---
title: How they fit together
description: Visitline, the working demo that the six blueprints were cut from, what its assistant may do alone, and which blueprint each part comes from.
---

Visitline is the working demo that the six blueprints were cut from. It's a multi-tenant appointment assistant for property and casualty claims inspections, built on Cloudflare Workers and Supabase, and it answers policyholders by text message and by phone through Twilio Agent Connect. The text channel is built and tested automatically against fakes, and switching it on is left to you, with your own carrier registration for US application-to-person messaging. No text has reached a real phone.

This project is independent and is not affiliated with or endorsed by Twilio.

## The working demo

The Today page below is what a supervisor at Harbor Ridge Adjusting sees first. Every name and number on it is fictional.

![The firm console's Today page for Harbor Ridge Adjusting, signed in as a supervisor, with the day's figures and a Needs a person list of two approvals and two handoffs, one of them from a number not on file.](./console-today.png)

Each tenant is a firm, either an independent adjusting firm or a carrier's claims office. Every staff user belongs to one firm with a role: admin, supervisor, adjuster, or viewer. Each firm also has an agent account that the assistant signs in as, so it goes through the same permission checks as everyone else. Policyholders have no login. They text or call their firm's number.

The demo has four fictional firms: Harbor Ridge Adjusting, Blue Heron Claims, Quillfen Mutual claims office, and Corrowind Independent Agents. Every person, claim, and phone number in them is synthetic, and phone numbers fall in the 555-0100 to 555-0199 range.

Staff land on the firm console, which has eight pages: Today, Approvals, Handoffs, Conversations, Supervision, Reminders, Policies, and Ledger. The line under each name says which blueprint the page shows, or what it's for. Each page shows the reader's own firm only.

## The whole system

Follow the numbered steps from the policyholder's call, and look for the dashed firm boundaries: each firm's Twilio resources and its rows stay apart.

![The whole working demo. A policyholder calls a firm's Twilio number. The Worker on Cloudflare Workers routes the call by the called number to a Durable Object, which talks with Twilio Conversation Relay, asks the model when a turn needs it, and writes to Supabase as the firm's agent account. Each firm's number, configuration, memory store, and rows sit inside a firm boundary, and texts are built and switched off.](./system.svg)

## What the assistant may do alone

Everything in the left column is code. A model is asked only in the two boxes on the right, and it can't skip a step on the left.

![One turn in six steps decided in code: find the policyholder and the visit, screen the message, settle it in code when the words allow, otherwise ask the model, check every tool call, and build the reply. A model is asked only for the topic classifier and the main call, and Supabase checks the firm's policy again on every write.](./turn-code-and-model.svg)

In one turn, the assistant does exactly one of these:

- Confirm the policyholder's inspection.
- Offer up to 3 open slots, and move the inspection to the one the policyholder picks, when the move is within the firm's policy.
- File a proposal for a supervisor when the move isn't within policy.
- Hand the conversation to a person.
- Say it can help only with the policyholder's own inspection, when asked about other customers or a queue.
- Ask for a missing detail, or ask a short clarifying question.

It acts only on the policyholder's own appointment in its own firm. None of its tools takes an id. A move is within policy when it keeps the same adjuster, stays in territory, ends before the inspection deadline, and fits the firm's business hours. Each firm's settings decide what the assistant may do alone, within limits that are fixed for every firm.

## What needs a supervisor

A change that the firm's policy check flags becomes a proposal. These are the rules it checks:

| Rule | When it triggers |
|---|---|
| Past the deadline | The new end time is after the inspection deadline. |
| Weekend | The slot is on a Saturday or Sunday, and the firm needs approval for weekends. |
| Outside business hours | The slot starts before opening, ends after closing, or crosses midnight. |
| Different adjuster | The adjuster changes, and the firm needs approval for that. |
| Out of territory | The new adjuster covers no territory with the policyholder's postal code. |
| Cancellation | The request is a cancellation. |

Admins and supervisors approve or decline each proposal on the Approvals page until it expires. The person who filed a proposal can't decide it. An expired proposal can never default to approval. [Human approval](/blueprints/human-approval/) has the details.

## What always goes to a person

- Questions about coverage, claim value, liability, or payment. The assistant never answers them, and no firm setting can change this. A firm can only add topics to the list.
- A request to talk to a person
- 2 unclear turns in a row
- 6 turns in a row that end with no action
- A text or call from a number that isn't a policyholder's in the firm
- A turn that fails, such as a malformed tool call or a loop over its budget

Each handoff is recorded, and staff claim and close it on the handoffs page. On a call, a person-only topic, a request for a person, or the conversation limit ends the call. Other handoffs keep it open.

## How the pieces connect

The working demo has six main parts. The policyholder reaches Twilio, Twilio reaches the Worker's channels, the channels hand each turn to the conversation core, and the core and the firm's staff both work in Supabase. The table after the diagram names the blueprint behind each part.

Each tag in the picture names the blueprint that part comes from.

![Four layers from the policyholder down: Twilio, the Worker on Cloudflare Workers, the conversation core, and Supabase, each tagged with the blueprints it comes from. Firm staff approve proposals, rule on flags, and read costs in Supabase.](./how-they-fit-together.svg)

## Which blueprint each part comes from

| Part | Where it runs | Blueprint |
|---|---|---|
| SMS channel and voice channel, with one Durable Object per call | Cloudflare Worker | [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/) |
| Routing by firm, the agent sign-in, row-level security, and one Twilio Conversation Memory store per firm | Worker, Supabase, and Twilio | [Multi-tenant Twilio Agent Connect](/blueprints/multi-tenant-agent-connect/) |
| Open slots and rebooking in the conversation core | Worker | [Outbound reminders and rescheduling](/blueprints/outbound-reminders-and-rescheduling/) |
| Proposals with a deadline and a default, passkey sign-off, and approvals expressed as messages in the [A2H (agent-to-human) protocol](https://github.com/twilio-labs/Agent2Human), an open specification published by Twilio Labs | Supabase and Worker | [Human approval](/blueprints/human-approval/) |
| The Twilio Conversation Intelligence webhook, stored results, operator results raising flags, and a supervisor's ruling published as guidance | Worker and Supabase | [Supervision loop](/blueprints/supervision-loop/) |
| Receipts, the price list, and the costs page | Supabase and Worker | [Per-conversation receipts](/blueprints/per-conversation-receipts/) |
| The insurance data model, firm policies, the person-only topics, handoffs, and the staff pages | Worker and Supabase | Working demo only |

All six blueprints are built, each in its own directory under the repository's `blueprints/`. A seventh, a bounded learning loop, is planned, and its first slice is the Misses tab in the firm console ([the blueprints](/blueprints/#a-planned-seventh-blueprint)). Each was cut from the working demo and trimmed to one fictional business and one scenario. The Cloudflare Workers blueprint, for example, keeps the SMS and voice channels and drops the tenants, database, conversation state, handoffs, and receipts. None has run on a real Twilio account as its own project. Each has run in its own automated tests, and a person has approved one request in the human approval blueprint with a real passkey.

## What isn't set up

- Nothing is deployed. The demo runs on your own machine. A manual deploy workflow exists, off unless the repository variable `DEPLOY_ENABLED` is `true`, and it has never run.
- The reset job (`src/jobs/reset.ts`) has a handler, but no schedule triggers it. On a deployed Worker, a cron runs every minute for proposal expiry and reminders, and for the planned live demo's periodic reset when `DEMO_LINE` is on. Locally nothing runs on a schedule, and `make run-jobs` runs the jobs by hand.
- Adding a person to a firm, and adding a firm, are done by the database's service role. Offices, territories, and people's roles change through audited database functions, with no page for them. Admins change the firm's policies on the Policies page.
