---
title: Per-conversation receipts
description: Record a priced receipt for every Twilio Agent Connect conversation, and total the cost per saved appointment from a versioned price list.
---

<div class="blueprint-summary"><span class="pill pill-pattern">Pattern</span> <span class="state state-working">Built, tested against fakes</span><p>The blueprint is in the repository at <a href="https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/per-conversation-receipts"><code>blueprints/per-conversation-receipts/</code></a>. Its tests run against D1 on the test machine. Its receipts haven't been compared with a real account's bill. It saves its figures between texts, and it isn't connected to a live agent yet.</p></div>

This pattern blueprint shows how an agent built on Twilio Agent Connect records a receipt for every conversation, prices it from a versioned price list, and totals cost per outcome. It was cut from the receipts in Visitline, the working demo, and trimmed to one channel, one business, and one outcome that matters: a saved appointment.

This project is independent and is not affiliated with or endorsed by Twilio.

## Know before you use it

- It isn't connected to a live agent yet. `meterText` saves the meter's figures between texts and writes the receipt, but you call it from your own agent. It has run in tests on one computer, and not in a deployed Worker or on a real Twilio account. [The architecture page](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/per-conversation-receipts/docs/architecture.md) shows where the calls go.
- It doesn't include the Agent Connect SDK. You call the meter from your own agent.
- A receipt doesn't say which business it belongs to. If one deployment serves several, add a `tenant_id` column. This blueprint and the multi-tenant one haven't been joined, and they use different databases.
- A conversation that never ends never gets a receipt. End quiet conversations after a set time, or report the open ones separately.

## Scenario

Thistledown Piano Tuning, a fictional business, texts its customers about their tuning appointments. Kimberly Tucker asks whether her Thursday tuning is still on, moves it to Friday, and confirms. That conversation gets a receipt. At the end of the week, the owner wants one number: what the assistant cost for each appointment it kept on the calendar.

## Claim

For a fixed set of recorded conversations, the receipts add up to a known total to the micro-dollar. A missing usage figure marks the receipt partial and never counts as 0, and changing the price list version changes the estimate without rewriting any receipt.

## What it runs on

This is a pattern blueprint, meant to run inside a platform blueprint's Worker. Its meter, price list, cost function, and report are plain TypeScript. Receipts are stored in SQLite through Cloudflare D1, which fits [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/) with one binding. It has been shown on Cloudflare Workers tooling only, with D1 through Miniflare, and hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints.

In the architecture picture, a receipt moves left to right: the meter counts and keeps its figures in D1 between texts, prepareReceipt prices them, and D1 keeps the receipt.

![Architecture of the receipts pattern: the platform turn handler feeds a meter, whose figures wait in D1 between texts, prepareReceipt prices them from the versioned price list, the receipt is written once to D1, and the cost report and usage report read the receipts.](./per-conversation-receipts.svg)

The lifecycle picture marks where a missing figure turns a receipt partial.

![A receipt's life in six steps: the meter is created, counts each text and model call and is saved after each text, finishes with nulls for anything unreported, is priced under the version in effect on the end date, is written once to D1, and is read by the reports.](./per-conversation-receipts-receipt-lifecycle.svg)

| Part | What it does |
|---|---|
| Outcomes | Lists how a conversation can end, and which endings count as a success |
| Meter | Counts one conversation's tokens, cache reads and writes, SMS segments, Twilio Conversation Orchestrator characters, Twilio Conversation Memory recalls, and timing |
| Price list | Versions of list prices, each line with its source page and the date it was read |
| Open conversations | Saves the meter's figures between texts, so a conversation can span many requests |
| Receipt store | Prices a finished conversation under the version in effect that day and writes it once |
| Report | Cost per outcome and per saved appointment, as recorded or re-estimated under any version |
| Usage report | Compares receipts with Twilio's usage records, read from a file |

## Set it up

You need Node.js 24 or later and Make (on macOS, it comes with the Xcode Command Line Tools). Nothing needs a Twilio account, a Cloudflare account, or a model key. The blueprint's workshop guide times the path at about 25 minutes.

1. Run `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio/blueprints/per-conversation-receipts`.
2. Run `make setup`.
3. Run `make conversation` to see one conversation and its receipt, or `make chat` to type your own.
4. Run `make reset`, `make load-fixtures`, and `make report`. The five recorded conversations total $0.162491, or $0.054164 per saved appointment fully loaded.
5. Run `make report VERSION=2026-12-10` to re-estimate under the older price list.
6. Run `make usage-report FROM=2026-12-11 TO=2026-12-11` to compare with a fake day of usage records.

## What its test proves

The claim test writes five recorded conversations to a real D1 database, in Miniflare, and checks figures worked out by hand:

- Each receipt is priced to the micro-dollar under the version in effect when its conversation ended.
- The receipts total $0.162491, with 3 saved appointments.
- A receipt with an unmeasured figure is partial, its line says "not measured," and a figure left out entirely is refused.
- Re-estimating under version 2026-12-10 gives $0.162086, and no stored row changes.
- The database refuses to update, delete, or replace a receipt.

More tests close and reopen the database between texts and get the same receipt as in one run, overlap two texts in an open conversation without losing usage, and give a conversation that was already open a partial receipt.

The repository's CI copies the blueprint to an empty directory and runs `make setup`, `make test`, and `make check` there.

## Design decisions

### We write one receipt per conversation

A conversation's outcome only exists once it ends, so one receipt holds the whole conversation. Visitline writes one receipt for each phone call and one for each text turn, and groups them when it reports. We didn't copy that because the grouping is a second rule every report has to run. The tradeoff is that a conversation that never ends never gets a receipt.

### Unknown is null, and null makes the receipt partial

The alternative was to record 0 for what wasn't measured. We didn't choose it because a total that counts a missing figure as 0 looks complete and is too low, and nothing on the report would show it. The meter also keeps a cache figure unknown when any one model call didn't report it, where Visitline's sum used to count that call as 0. The tradeoff is that partial receipts leave every total uncertain: too low when a text, a character, or a recall wasn't measured, and possibly too high when a cache figure wasn't, because cached tokens are then priced as new input.

### The price list holds only what a receipt can measure

Visitline prices Conversation Memory generation and Twilio Conversation Intelligence operators too, which no receipt can measure, so every one of its receipts is partial. Here those costs are listed as what receipts can't see, and the usage report shows their size. The tradeoff is that a receipt total leaves them out without marking itself partial.

### Prices are versioned, and a receipt is never rewritten

Re-estimating is a read, and database triggers refuse every update, delete, and replacement. The alternative was to recompute stored costs when prices change. We didn't choose it because nobody could then explain last month's report. The tradeoff is that a new price needs a code change.

### We keep receipts in SQLite through D1

D1 runs in the same Worker as the platform blueprint, and on a laptop through Miniflare with no server. The alternative was plain Postgres, which Visitline uses. We didn't choose it because a database server for one table would take up most of a one-hour workshop. The tradeoff is no row-level security and no database functions, so the cost is computed in TypeScript.

## Use it in your own project

[The guide to using receipts in your own project](https://github.com/busse/blueprints-for-twilio/blob/main/blueprints/per-conversation-receipts/docs/adopting.md) says which files to copy, what to change, how to keep the meter's figures between texts, and which tests to bring. Your own outcomes go in one small file and one line of the migration, and a project that doesn't use Conversation Orchestrator passes one option.

## What receipts can't see

- Conversation Memory generation and Conversation Intelligence operators, which run on Twilio's side
- Phone number fees, carrier fees, and registration fees
- The model provider's minimums, taxes, and discounts
- Picture messages. The meter counts the words sent with a picture as an ordinary text

SMS segments are estimated from the text, and Twilio's count can differ. On the fake example day, receipts account for $0.161131 of $0.330000 billed.

Visitline's receipts have been compared with a real bill twice. The first time was on December 10, 2026, across five conversations on six real calls. Its receipts for four short test calls said $0.08 to $0.16 each, while the real cost averaged about $0.73, mostly because a Conversation Intelligence rule ran a sentiment operator on every message. [Costs](/costs/) has both comparisons.

## What has run against real Twilio

| What | Status |
|---|---|
| This blueprint's receipts, cost per saved appointment, and dry usage report | Run automatically against D1 in Miniflare and fake usage records, in the blueprint's own CI job. No person has run it. |
| This blueprint's receipts compared with a real account's bill | Not run |
| This blueprint's README and workshop guide, followed in a fresh copy | Run automatically against a fresh copy on the local path, by an automated agent. No person has followed them. |
| SMS segment estimates compared with Twilio's own count | Run automatically against the published GSM-7 and UCS-2 rules. Not compared with Twilio's count, since no text has reached a real phone. |
| A text conversation through a real Twilio number | Not run. Switching texts on is left to you, with your own carrier registration for US application-to-person messaging. No text has reached a real phone. |
| Visitline's receipts, which this blueprint was cut from, compared with Twilio's usage records | Run on a real account by a person, on December 10, 2026, by hand, and again against a usage report covering December 10 and 11, 2026 |

## What automated tests cover and what a person has tested

Automated tests cover the claim and the meter, its figures saved between texts, the price list, the rounding, the outcomes, and the usage report, against D1 in Miniflare. Nothing in this blueprint has been tested by a person on a real Twilio account, its receipts haven't been compared with a real bill, and the usage records it reconciles against are fake. An automated agent followed the blueprint's README in a fresh copy, on the local path, and that run timed the workshop guide. No person has followed it yet.

## State

Built and tested against fakes in its own tests. [Costs](/costs/) has the working demo's price list and a worked example.
