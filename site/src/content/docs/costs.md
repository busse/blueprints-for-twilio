---
title: Costs
description: What a conversation with a Twilio Agent Connect agent costs, how the working demo estimates it, and how the estimate compared with a real bill.
---

This page explains how Visitline, the working demo, estimates what one conversation with a Twilio Agent Connect agent costs. Every figure on it is an estimate at list prices, taken from the repository's `docs/receipts-and-costs.md` and the price list in `src/domain/prices.ts`. The prices were read from each vendor's public pricing page on December 10, 2026, and the worked examples use synthetic conversations. The demo reports costs for staff to read. It doesn't bill anyone.

This project is independent and is not affiliated with or endorsed by Twilio.

## What a receipt records

Every turn that found an appointment or a claim records a receipt: the model's input and output tokens, with the prompt cache's reads and writes, SMS segments each way, voice seconds, transcription seconds, the characters Twilio Conversation Orchestrator ingested, Twilio Conversation Memory usage, Twilio Conversation Intelligence operator characters, latency and the turn's timing, tool calls, and the outcome. The database prices the receipt from that usage. A voice call records one receipt for the whole call.

A usage figure the channel couldn't measure is stored as empty, and the receipt is marked partial. Today every receipt from the SMS and voice channels is partial, because neither can see how many characters Conversation Memory reads to generate memories, or how many characters Conversation Intelligence language operators read and write.

## What's known when

| When it's known | Cost | Where it's recorded |
|---|---|---|
| At the end of the conversation | Model tokens, call minutes, Twilio Conversation Relay minutes, transcription seconds, SMS segments (estimated), and Orchestrator characters (counted from the text the Worker sees) | On the receipt |
| A few seconds after the end | Conversation Intelligence operator characters, from the webhook that delivers each result | Added to the firm's ledger as a second figure |
| Only from Twilio's usage records, a day or more later | Conversation Memory generation, carrier fees, number fees, registration fees, profile fees, and Twilio's own count of anything the receipts estimate | A daily reconciliation table the operator's usage report fills |

The summary operator runs after the call ends, so its size can't be on the receipt. The webhook that delivers the summary carries `metadata.system.inputCharacters` and `outputCharacters`, which Twilio's [Explore language operator results](https://www.twilio.com/docs/conversations/intelligence/explore-language-operator-results) page says correspond to the billable units. The demo stores the payload, reads the two counts in the database, and prices them at the operator line of the price list. The firm's ledger shows the estimate at the end of the conversation and the estimate with those operators added.

## The price list

The price list is versioned. Each receipt is priced by the latest version in effect on its UTC date and stores that version's name. A new price means a new version, and old versions stay. Visitline's current version is `2026-12-12`, in effect from December 12, 2026. Version `2026-12-11` added four lines to version `2026-12-10`, and `2026-12-12` adds two for custom operators. The prices were read on December 10 and 11, 2026.

Lines in every version:

| Item | Price | Unit | Source |
|---|---|---|---|
| Model input tokens, `claude-haiku-5-5` | $0.10 | Per million tokens, for prompts up to 100,000 tokens | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Model output tokens, `claude-haiku-5-5` | $0.50 | Per million tokens, for prompts up to 100,000 tokens | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Outbound SMS segment | $0.0083 | Per segment, US | [Twilio SMS pricing, US](https://www.twilio.com/en-us/sms/pricing/us) |
| Inbound SMS segment | $0.0083 | Per segment, US | [Twilio SMS pricing, US](https://www.twilio.com/en-us/sms/pricing/us) |
| Inbound call minute | $0.0085 | Per minute on a local US number | [Twilio voice pricing, US](https://www.twilio.com/en-us/voice/pricing/us) |
| Twilio Conversation Relay minute | $0.07 | Per minute | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |
| Conversation Orchestrator ingestion | $0.0002 | Per 1,000 characters | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |
| Conversation Memory generation | $0.0028 | Per 1,000 characters, input plus output | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |
| Conversation Memory recall | $0.007 | Per recall | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |

Lines version `2026-12-11` adds:

| Item | Price | Unit | Source |
|---|---|---|---|
| Model input tokens read from the prompt cache, `claude-haiku-5-5` | $0.01 | Per million cache hit and refresh tokens, for prompts up to 100,000 tokens | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Model input tokens written to the prompt cache, `claude-haiku-5-5` | $0.125 | Per million 5-minute cache write tokens, for prompts up to 100,000 tokens | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Real-time transcription of a call | $0.027 | Per minute of streaming Conversation Intelligence transcription, counted by the second | [Twilio voice pricing, US](https://www.twilio.com/en-us/voice/pricing/us) |
| Conversation Intelligence language operators | $0.005 | Per 1,000 characters of Twilio-authored operators, input plus output | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |

Conversation Intelligence operators have a price line in version `2026-12-11`. No receipt can measure them, so they still make every receipt partial, and the ledger adds them from the summary webhook a few seconds after the end.

That line is the rate for Twilio-authored operators, such as the summary. Custom operators, the kind the supervision loop creates, are priced differently: $0.002 per 1,000 input characters and $0.018 per 1,000 output characters. Price list version 2026-12-12 adds those two lines, read on Twilio's Conversational AI pricing page on December 11, 2026. A result doesn't say which kind of operator produced it, so the app treats an operator as Twilio-authored when Twilio publishes its id and as custom otherwise, and records whether it knew the kind because it created the operator or assumed it. A custom operator's characters received before December 12, 2026 count as unpriced, since earlier versions have no custom price. The first real custom operator results, after a reminder call on December 11, 2026, read 6,159 input characters and wrote 126 in all: $0.014586 at the custom prices, against $0.031425 at the Twilio-authored rate, worked from the published prices and not yet checked against a bill.

These costs aren't in any version:

- Carrier fees on SMS
- The monthly fee for each phone number, and the fees for US application-to-person (A2P 10DLC) messaging registration
- The fee for a message that ends in a failed status
- Conversation Memory profile fees

## How a cost is computed

1. Make one line for each price item.
2. Take the prompt cache's reads and writes out of the input tokens. The input line prices what's left.
3. Turn voice seconds into whole minutes, rounded up, for the call minute and the Conversation Relay minute. Transcription is priced by the second.
4. Price each line as quantity times price, divided by the unit quantity, in millionths of a dollar (micro-dollars). Round half up. All arithmetic is in integers.
5. Add the rounded lines for the total.
6. Mark the receipt partial when any figure is unmeasured, or when a figure above 0 has no price line.

## A text message turn, worked by hand

This synthetic turn used 2,480 input tokens, none from the cache, 118 output tokens, 1 SMS segment each way, 151 characters through Conversation Orchestrator, and 520 characters of Conversation Memory generation.

| Line | Calculation | Micro-dollars |
|---|---|---|
| Input tokens | 2,480 × $0.10 ÷ 1,000,000 | 248 |
| Output tokens | 118 × $0.50 ÷ 1,000,000 | 59 |
| Outbound segment | 1 × $0.0083 | 8,300 |
| Inbound segment | 1 × $0.0083 | 8,300 |
| Orchestrator ingestion | 151 × $0.0002 ÷ 1,000, which is 30.2 | 30 |
| Memory generation | 520 × $0.0028 ÷ 1,000 | 1,456 |
| Total | | 18,393 |

That turn costs an estimated $0.018393 at list prices under either version. Without the Memory generation figure, as the SMS channel records it today, the estimate is $0.016937 and the receipt is partial. Under version `2026-12-11` it's also partial because Conversation Intelligence operators aren't measured. The two SMS segments are most of the cost.

If 1,500 of those input tokens had been read from the prompt cache and 400 written to it, version `2026-12-11` prices the input as 580 uncached tokens (58), 1,500 cache reads (15), and 400 cache writes (50), so 123 micro-dollars in place of 248.

## Cost per saved inspection

A saved inspection is one the assistant kept from being missed: a confirmation that held, a move within policy, or a proposal to move that a supervisor approved. Receipts for the same policyholder, firm, and channel, each within 24 hours of the one before, form one conversation. The report gives two figures:

| Figure | Definition |
|---|---|
| Cost per saved inspection, from the conversations that saved one | The total cost of the conversations that saved an inspection, divided by the number of distinct inspections they saved |
| Cost per saved inspection, fully loaded | The total cost of every conversation in the period, divided by the number of distinct inspections saved |

After a fresh seed on or after December 11, 2026, the costs page shows these figures. They're estimates at list prices under version `2026-12-11`, on synthetic seeded conversations, and every seeded receipt is partial.

| Firm | Saved inspections | Cost of the conversations that saved them | Cost per saved inspection, from those conversations | Cost of every conversation | Cost per saved inspection, fully loaded |
|---|---|---|---|---|---|
| Harbor Ridge Adjusting | 3 | $0.090324 | $0.030108 | $0.438110 | $0.146037 |
| Blue Heron Claims | 2 | $0.073302 | $0.036651 | $0.115483 | $0.057742 |
| Quillfen Mutual claims office | 2 | $0.043809 | $0.021905 | $0.338008 | $0.169004 |
| Corrowind Independent Agents | 3 | $0.267704 | $0.089235 | $0.293004 | $0.097668 |

Corrowind's first figure is higher because one of its saved inspections came from a seeded phone call, and Conversation Relay minutes and transcription cost more than text messages. Harbor Ridge's and Quillfen Mutual's fully loaded figures are higher because each has a seeded call that saved nothing.

## Compared with a real account

The receipts have been compared with a real Twilio account's bill twice. Both comparisons cover eight demonstration calls on one account at most, and they aren't a benchmark.

### Two days against the bill

Twilio's usage records for December 10 and 11, 2026 (UTC) cover eight synthetic test calls, and they count seven inbound calls. A reset of the local database removed the receipts of the six earlier calls. The receipts of the two later calls, 78 and 41 seconds long, are still stored.

Compare the purple segment in the two bars. It's the Conversation Intelligence operators, and most of it is the sentiment rule that ran on every message for part of December 10.

![Two bars, each one dollar. On Twilio's two-day bill, 70 cents of each dollar went to Conversation Intelligence operators, mostly a sentiment rule that ran on every message. On the two calls with stored receipts, with only the summary at the end, 67 cents went to Conversation Relay and 8 cents to Conversation Intelligence.](./cost-of-a-call.svg)

| Usage category | Twilio charged | The two stored real calls | Why they differ |
|---|---|---|---|
| Conversation Intelligence language operators | $2.440000 (488 thousand characters) | $0.024340 measured after the end (4,868 characters) | A sentiment rule on every communication early on December 10 accounts for about 472 thousand characters. Summaries at the end of each conversation account for the rest. |
| Real-time transcription | $0.173740 (6.43 minutes) | $0.053550 (119 seconds) | The six calls without receipts. Twilio bills by the fraction of a minute, as the receipt does. |
| Conversation Relay | $0.770000 (11 minutes) | $0.210000 (3 minutes) | The six calls without receipts. Eleven minutes for seven calls fits rounding each call up to a whole minute, as the receipt does. |
| Voice calls | $0.093500 (11 minutes) | $0.025500 (3 minutes) | The same as Conversation Relay. |
| Conversation Orchestrator ingestion | $0.002000 (10 thousand characters) | $0.000402 (2,010 characters) | Twilio counts what it ingests, and the Worker counts the words and replies it sees. The gap is under a cent. |
| Conversation Memory and SMS | $0 | $0 | Nothing billed. |

The first run of the usage report compared the bill with 24 receipts, and 22 of them were seeded synthetic conversations. The report now leaves out seeded receipts and says how many it left out.

### How Conversation Intelligence counts input

Twilio's [Understanding Conversation Intelligence billing](https://www.twilio.com/docs/conversations/intelligence/understanding-billing) page (read December 11, 2026) says billing "is calculated per language operator execution." Each execution's input is the conversation's transcript plus the operator's prompts, and Twilio-authored operators are billed on input and output characters together, at $0.005 per 1,000. Each operator in a rule is its own execution. With the `COMMUNICATION` trigger an operator runs on every communication, and Twilio's [Conversation lifecycle](https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle) page says Conversation Relay writes each text-to-speech fragment as its own communication. A rule like that rereads a growing transcript dozens of times a call.

The bill fits that reading. The two measured summaries were 3,026 and 1,842 characters, about 2,400 an execution. The 472 thousand characters billed on December 10 with the sentiment rule on come to about 45 executions a call over four calls, and the first call sent 35 webhook posts in 65 seconds. The other 16 thousand are about seven summaries. Those two steps are consistent with Twilio's page, and they aren't proven, since the per-execution counts of the December 10 calls weren't stored.

### December 10, by hand

The first comparison was made by hand on December 10, 2026. That day six short synthetic test calls were placed to one firm's number. The first was refused at the Conversation Relay socket before any conversation, and five became conversations, about 8 minutes in all.

- At about 9:45pm, after the first four conversations, the account's usage records showed $2.92 for the day, of which Conversation Intelligence language operators were $2.36 (81%). A Conversation Intelligence rule then ran a sentiment operator on every message.
- The receipts for those four conversations said $0.08 to $0.16 each, while the real cost averaged about $0.73, because the price list then had no Conversation Intelligence or transcription line.
- Real-time sentiment was then turned off. The fifth conversation, an 84-second call, cost $0.194 in the usage records, and its receipt said $0.160. The $0.034 difference was transcription.
- By about 9:50pm the day's total was $3.11, with Conversation Intelligence still at $2.36.

The cost of the sentiment rule is documented. Twilio's [Conversation lifecycle](https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle) page (read December 11, 2026) says Conversation Relay writes "each TTS fragment" as "a separate communication," three to five for one spoken reply, and that operators with the `COMMUNICATION` trigger "fire per-fragment (cost multiplier)." It recommends the `CONVERSATION_END` trigger for per-turn analysis, which is what the summary uses.

The same page recommends closing a voice conversation when the call ends. The setup on that day kept it open for 30 minutes after the last communication, so the summary ran only then, and a call back within the window joined the same conversation and its one summary. Setup now closes it when the call ends, so each call gets its own summary soon after it ends. The change was applied to the real account on December 11, 2026, and on a call that day the summary arrived 2 seconds after the call's receipt. Its effect on cost hasn't been measured.

Version `2026-12-11` added the transcription and operator lines after this comparison, and setup no longer creates the rule that runs on every message unless you ask for it. The sample is five conversations on one day on one account, so treat it as one data point. `make usage-report FROM=<date> TO=<date>` repeats the comparison for any period.

## A call's Durable Object

The price list doesn't include Cloudflare. For the voice channel, Cloudflare's [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) page (dated November 13, 2026, read December 10, 2026) lists these Workers Paid rates:

| Item | Included each month | Then |
|---|---|---|
| Duration | 400,000 GB-s | $12.50 per million GB-s |
| Requests | 1 million | $0.15 per million |

The call object keeps its socket open for the whole call, so it's billed for every second, on 128 MB. One minute is 0.125 GB × 60 seconds = 7.5 GB-s, which is about $0.000094 after the included amount, or about $0.094 per 1,000 call minutes. The included amount covers about 53,300 call minutes a month. These figures are arithmetic from the published rates. They aren't a measured bill, and they leave out the Worker's own requests, telephony, speech, and the model.

## What a conversation cost on real calls

These figures come from the eight demonstration calls above. Twilio's bill doesn't include model tokens, and the receipts do.

| Figure | Per call |
|---|---|
| Twilio's bill as charged, with the sentiment rule on for part of the period ($3.479240 ÷ 7 billed calls) | $0.497034 |
| Twilio's bill with one measured summary in place of the operator line | $0.160633 |
| Receipts at the end of the conversation, the two stored calls, averaged | $0.145703 |
| Receipts plus the operators measured after the end, the two stored calls, averaged | $0.157873 |

Neither stored call counts as a saved inspection, because both ended with a handoff to a person. So the cost per saved inspection here divides the cost per conversation by an assumed share of conversations that save one:

| Share that save an inspection | At $0.160633 a call | At $0.497034 a call |
|---|---|---|
| 25% | $0.64 | $1.99 |
| 50% | $0.32 | $0.99 |
| 75% | $0.21 | $0.66 |

## The value of a saved inspection

The value of a saved inspection is an assumption you can change. One way to set it:

| Assumption | Value |
|---|---|
| Adjuster time lost to a missed inspection | 1.5 hours |
| Adjuster's loaded cost per hour | $60 |
| Office time to rebook the visit | 0.25 hours |
| Office staff's loaded cost per hour | $32 |
| Value of one saved inspection | $98 |

If an adjuster's policyholders have 60 conversations in a month and 6 of them save an inspection, the saved inspections are worth $588 and the conversations cost $9.64 with the summary-only setup. At those figures the assistant covers its Twilio cost if 1 conversation in 610 saves an inspection.

## Keeping operator cost in check

Real-time operators are off in the demo's setup, and the summary at the end of a conversation cost $0.009 to $0.015 a call on the bill above. To cap operator cost, a firm can:

- Keep every operator on the `CONVERSATION_END` trigger, or use "Every N communications" when live analysis is needed
- Count operators per rule, since each one pays for the whole transcript
- Leave Conversation Memory and Enterprise Knowledge off as operator context unless an operator needs them
- Set a Twilio [usage trigger](https://www.twilio.com/docs/usage/api/usage-trigger) on the operators' category with a daily amount
- Run the usage report's daily reconciliation and watch the difference it stores

## What isn't measured

- Conversation Memory generation characters, and Conversation Intelligence operator characters on the receipt itself (the ledger adds them after the end)
- The prompt cache, whenever one model call in a turn didn't report it
- Whether Twilio counts the same Orchestrator characters the Worker counts
- Twilio's own SMS segment count, which may differ from the estimate
- The billed length of a call. The receipt rounds each call up to whole minutes, and the two-day bill fits Twilio doing the same, but Twilio's pages don't say so.
