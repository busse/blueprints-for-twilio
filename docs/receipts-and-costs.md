# Receipts and costs

Every turn the scheduling assistant handles produces a receipt, and the database prices each receipt from the usage it records. This page covers what a receipt records, the price list and where each price came from, how a cost is computed, what counts as a saved inspection, how receipts compared with a real account's bill, what a conversation cost on real calls, and what isn't measured yet.

Receipts are estimates built from what the app can measure. Every figure on this page and in the app is an estimate at list prices, computed from synthetic conversations. The app reports costs for staff to read. It doesn't bill anyone, and it holds no payment details.

## What's known when

A receipt is written when a turn or a call ends, and it prices what the channel can measure at that moment. Some costs are known only later. This table says which figure is known when, and where it's recorded:

| When it's known | Cost | Where it's recorded |
|---|---|---|
| At the end of the conversation | Model tokens, call minutes, Twilio Conversation Relay minutes, real-time transcription seconds, SMS segments (estimated from the text), and Twilio Conversation Orchestrator characters (counted from the text the Worker sees) | On the receipt |
| A few seconds after the end | Twilio Conversation Intelligence language operator characters, from the webhook that delivers each result | `intelligence_events.operator_characters`, added to the ledger as a second figure |
| Only from Twilio's usage records, a day or more later | Twilio Conversation Memory generation, carrier fees, phone number fees, A2P 10DLC registration fees, Conversation Memory profile fees, the fee for a failed message, and Twilio's own count of anything the receipts estimate | `usage_reconciliations`, by day, through `make usage-report STORE=1` |

A receipt still leaves Conversation Intelligence and Memory generation unmeasured, so every receipt a channel records today is marked partial, and the report says so next to every total. The ledger adds the operator characters measured after the end, so a firm sees both figures: the estimate at the end of the conversation, and the estimate with the operators included.

## Measured against a real account

The receipts have been compared with a real account's bill twice: once by hand on December 10, 2026, and once against a usage report covering December 10 and 11, 2026. Both cover eight demonstration calls on one account at most. They're data points, and they aren't a benchmark.

### Two days against the bill

Twilio's usage records for December 10 and 11, 2026 (UTC) cover eight synthetic test calls. They count seven inbound calls, seven transcriptions, and seven Conversation Relay sessions. The first call on December 10 was refused at the Conversation Relay socket before any conversation, and whether that explains the eighth call isn't confirmed. A reset of the local database on December 11 removed the receipts of the six earlier calls. The receipts of the two later calls, a 78-second call and a 41-second call, are still stored, with the summary webhook for each.

Compare the purple segment in the two bars. It's the Conversation Intelligence operators, and most of it is the sentiment rule that ran on every message for part of December 10.

![Two bars, each one dollar. On Twilio's two-day bill, 70 cents of each dollar went to Conversation Intelligence operators, mostly a sentiment rule that ran on every message. On the two calls with stored receipts, with only the summary at the end, 67 cents went to Conversation Relay and 8 cents to Conversation Intelligence.](images/cost-of-a-call.svg)

| Usage category | Twilio charged | The report's receipts, first run | The two stored real calls | Why they differ |
|---|---|---|---|---|
| Conversation Intelligence language operators | $2.440000 (488 thousand characters) | $0 (not measured) | $0 on the receipts, $0.024340 measured after the end (4,868 characters) | A sentiment rule on every communication early on December 10 accounts for about 472 thousand characters. End-of-conversation summaries account for the rest (see "How Conversation Intelligence counts input"). |
| Real-time transcription | $0.173740 (6.43 minutes, 7 transcriptions) | $0.222750 | $0.053550 (119 seconds) | The first run counted three seeded calls (376 seconds). Twilio bills by the fraction of a minute, the way the receipt counts it: 6.43462 minutes × $0.027 is $0.173735. |
| Conversation Relay | $0.770000 (11 minutes, 7 sessions) | $0.700000 | $0.210000 (3 minutes) | The first run counted 7 seeded minutes. The six calls whose receipts were removed account for the other 8 billed minutes. |
| Voice calls | $0.093500 (11 minutes, 7 calls) | $0.085000 | $0.025500 (3 minutes) | The same as Conversation Relay. |
| Conversation Orchestrator ingestion | $0.002000 (10 thousand characters) | $0.002244 | $0.000402 (2,010 characters) | The first run counted seeded text messages. Twilio counts what it ingests, and the Worker counts the caller's words and the replies. The gap is under a cent. |
| Conversation Memory | $0 | $0.057484 | $0 (not measured) | Twilio billed no Memory in these days. The first run's figure is all seeded receipts. |
| SMS | $0 | $0.398400 | $0 | No real text messages were sent. The first run's figure is all seeded receipts. |
| Total of Twilio products | $3.479240 | $1.465878 | $0.289452, plus $0.024340 after the end | The model tokens aren't on Twilio's bill. They were $0.001953 for the two stored calls. |

The first run of the usage report counted 24 receipts, and 22 of them were seeded synthetic text conversations and calls. Its 42% match with the bill was mostly an accident of the seed. The report now leaves out every receipt the seed wrote (the seed records them with no recorder) and says how many it left out.

Three findings hold for the two stored calls:

- Call minutes. The receipt rounds each call up to a whole minute (78 seconds is 2, 41 seconds is 1). Twilio billed 11 minutes for seven calls whose transcriptions added up to 6.43 minutes, which fits rounding each call up and doesn't fit adding up the seconds.
- Transcription. Twilio bills the fraction of a minute, as the receipt does.
- Conversation Intelligence. Each summary webhook carries the characters the operator read and wrote, so the cost is measurable a few seconds after the call. The two summaries were 3,026 characters ($0.015130) and 1,842 characters ($0.009210).

### How Conversation Intelligence counts input

Twilio's [Understanding Conversation Intelligence billing](https://www.twilio.com/docs/conversations/intelligence/understanding-billing) page (read December 11, 2026) says billing "is calculated per language operator execution." The input of each execution is the conversation's transcript, the operator's system and user prompts, and, when Conversation Memory or Enterprise Knowledge is turned on as context, tool definitions and any content a tool returns. Twilio-authored operators are "billed at a flat rate based on the combined number of input and output characters," which the [pricing page](https://www.twilio.com/en-us/products/conversational-ai/pricing) lists at $0.005 per 1,000 characters. Each operator in a rule runs as its own execution. The [Explore language operator results](https://www.twilio.com/docs/conversations/intelligence/explore-language-operator-results) page says a result's `metadata.system.inputCharacters` and `outputCharacters` correspond to the billable units.

So an operator pays for the whole transcript each time it runs. With the `COMMUNICATION` trigger it runs on each communication, and Twilio's [Conversation lifecycle](https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle) page says Conversation Relay writes each text-to-speech fragment as a separate communication, three to five for one spoken reply. A rule like that rereads a growing transcript dozens of times per call, so its cost grows faster than the call's length.

The bill fits that reading:

1. The two measured summaries read 2,682 and 1,603 characters and wrote 344 and 239, so one execution on a short call is about 2,400 characters.
2. On December 10, the usage records showed 472 thousand characters after the first four conversations, while the sentiment rule ran on every communication. At about 2,400 to 2,700 characters an execution, that's about 175 to 197 executions, or about 45 per call. The first call alone sent 35 webhook posts in 65 seconds.
3. The other 16 thousand characters in the two-day total are about what seven summaries of that size come to.

The second and third points are consistent with the billing page, and they aren't proven. The per-execution counts of the December 10 calls weren't stored, and the usage records don't say what their count column (5 for these two days) counts.

### December 10, by hand

On December 10, 2026, six short synthetic test calls were placed on a real Twilio account, and five of them became conversations (about 8 minutes in all). The first call was refused at the Twilio Conversation Relay socket before any conversation. That account's usage records for the day showed this:

| Usage category | Quantity | Billed |
|---|---|---|
| Conversation Intelligence language operators | 472 thousand characters | $2.36 |
| Twilio Conversation Relay | 8 minutes | $0.56 |
| Real-time transcription for voice | 5 transcriptions, 4.52 minutes | $0.122 |
| Inbound local calls | 8 minutes | $0.068 |
| Twilio Conversation Orchestrator ingestion | 5 thousand characters | $0.001 |

At about 9:45pm that day, after the first four conversations, the usage records showed $2.92 for the day, of which Conversation Intelligence was $2.36 (81%). The configuration then had a rule that ran a sentiment operator on every message, and it sent 35 webhook posts during one 65-second call, the first conversation. The receipts for those four conversations said $0.08 to $0.16 each, while the real cost averaged about $0.73 ($2.92 over four), because the price list had no Conversation Intelligence line.

That figure is documented behavior. Twilio's [Conversation lifecycle](https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle) page (read December 11, 2026) says Twilio Conversation Relay writes "each TTS fragment" as "a separate communication," three to five for one spoken reply, and that operators with the `COMMUNICATION` trigger "fire per-fragment (cost multiplier)." A rule on every communication runs on each fragment of every reply, which is why it was most of the day's spend. The page recommends the `CONVERSATION_END` trigger for per-turn analysis.

Real-time sentiment was then turned off, leaving only the summary at the end of a conversation. The fifth conversation, an 84-second call after that, cost $0.194 in the usage records, and the app's receipt for it said $0.160. The $0.034 difference is transcription, which the price list didn't have either. By about 9:50pm the day's total was $3.11, with Conversation Intelligence still at $2.36. Price list version 2026-12-11 adds both, and setup no longer creates the real-time rule unless `.env` asks for it ([docs/twilio-setup.md](twilio-setup.md)).

The usage records imply $0.005 per 1,000 characters for the operators and about $0.027 per minute for transcription. Both match Twilio's published prices, which the price list uses with their sources.

### Compare any period yourself

`make usage-report` reads the account's usage records for a period and the app's receipts for the same days, and prints both side by side. It's a local operator tool: it reads the usage records with the API key from `.env`, and every firm's receipts and Conversation Intelligence results from the local database with the service role.

```sh
make usage-report FROM=2026-12-10 TO=2026-12-10
make usage-report FROM=2026-12-10 TO=2026-12-11 STORE=1
make usage-report FROM=2026-12-01 TO=2026-12-10 DRY_RUN=1
npm run usage:report -- --from 2026-12-10 --to 2026-12-10
```

It prints:

1. Spend by product from the usage records, adding up leaf categories only
2. Twilio's own `totalprice` next to that sum, as a check
3. The total of the receipts the channels recorded for the same UTC days, split into Twilio products and model tokens, since the model provider bills tokens and Twilio's records never include them. Seeded receipts are left out and counted.
4. The Conversation Intelligence characters measured after conversations ended, priced at the list price in effect on the day each result arrived
5. The difference between the usage records and those two figures
6. The products with spend in the usage records that neither figure covers, and why

With `STORE=1` (`--store`), it also reads the usage records one UTC day at a time, up to 31 days, and replaces those days' rows in `usage_reconciliations`. Each row holds a day, a product, what Twilio billed, what the receipts estimated, what was measured after the end, and the difference, which the database computes. Twilio's records for a day can change until the day closes, so run it again for the same days a day later. Usage records cover the whole account, every firm together, so no API role can read the table. A firm's ledger shows only that firm's figures.

Twilio's usage records nest. `conversation-intelligence` holds `twilio-authored-language-operators-input-output`, `calls` holds `calls-inbound`, which holds `calls-inbound-local`, and `totalprice` holds everything. Adding up every row counts the same spend two or three times. For the example day it would say $8.841 where Twilio billed $3.111. The report counts a record only when no record in the same answer is one of its children, and it lists any category it doesn't recognize so you can check it. Twilio's usage record page lists the category names without saying how they nest, so the report's pairs come from the names and from the example day, where each parent's price equaled its child's. The same page says the categories may not add up to `totalprice`, because some costs fall outside any category, so the report prints any gap it finds. A dry run prints the request it would make and reads nothing. The output is masked like the setup scripts' output, so it never prints a credential. The unit tests in `test/twilio/usage-report.test.ts` run it against a fake that answers with the example day's records.

## What a receipt records

A receipt is one row in the `receipts` table for one turn or exchange. The SMS channel records one for every turn that found an appointment or a claim, through `receipt_record` under the firm's agent account. The voice channel records one per call the same way. The seed records its receipts through `receipt_write` as the service role. Both functions compute the cost in the database from the usage they're given. Neither takes a cost from the caller.

A usage column that's null means the channel that recorded the receipt didn't measure that figure. Receipts written before a column existed hold null in it, and their stored cost and price list version stay as they were.

| Column | What it holds | What the SMS channel records today |
|---|---|---|
| `channel`, `model_name`, `outcome` | The channel, the model that answered, and what the turn did | Recorded |
| `input_tokens`, `output_tokens` | Model tokens across every model call in the turn, the topic classifier included. Input counts the prompt cache's reads and writes too. | Measured from the provider's reported usage |
| `cache_read_input_tokens`, `cache_write_input_tokens` | The part of the input tokens read from, and written to, the prompt cache | Summed from the provider's reported usage over the turn's model calls. Null (not measured) when any call with input tokens didn't report the figure, which makes the receipt partial. Adding up only the calls that did report would count the silent call as 0. A call with no input tokens counts as 0. |
| `message_segments` | Outbound SMS segments | Estimated from the reply text, as described in [How SMS segments are counted](#how-sms-segments-are-counted) |
| `inbound_message_segments` | Inbound SMS segments | Estimated from the message text the same way |
| `voice_seconds`, `transcription_seconds` | Seconds of a phone call, and seconds of its real-time transcription | 0 |
| `orchestrator_characters` | Characters Conversation Orchestrator ingested | The characters of the policyholder's message plus the reply sent, counted as Unicode code points |
| `memory_generation_characters` | Characters Conversation Memory read and wrote to generate memories | Not measured (null) |
| `memory_recalls` | Conversation Memory recalls | 0, because the channel leaves the SDK's memory mode at its default, which recalls nothing |
| `intelligence_operator_characters` | Characters Conversation Intelligence language operators read and wrote | Not measured (null) |
| `latency_ms`, `tool_calls` | Model latency and tool calls in the turn | Measured |
| `model_calls`, `classifier_ms`, `model_ms`, `tool_ms`, `first_token_ms` | The turn's timing: model calls, the topic classifier's time, the summed time of every model call and every tool call, and the time to the first token | Measured, except time to the first token, which is a voice figure |
| `estimated_cost_micro_usd` | The total cost in millionths of a US dollar | Computed by the database |
| `cost_breakdown` | The cost line by line, as JSON | Computed by the database |
| `cost_partial` | Whether any figure that would carry a cost was unmeasured or unpriced | Computed by the database |
| `price_list_version` | The price list version that priced the receipt | Chosen by the database |

The voice channel records the call's length as both its voice seconds and its transcription seconds. It sums the prompt cache figures over the call's turns, and a call's figure is null once any turn's figure is null, so the cache lines are then not measured and the receipt is partial.

The timing columns are for staff and for tuning. They're never priced.

### How SMS segments are counted

`src/domain/sms-segments.ts` estimates the segments of each text, in and out. The encodings come from 3GPP TS 23.038 (section 6.2.1 for the GSM 7-bit default alphabet and section 6.2.1.1 for its extension table). The segment sizes come from Twilio's [SMS character limit](https://www.twilio.com/docs/glossary/what-sms-character-limit) page, and the two places an extension character takes from Twilio's [GSM-7 character encoding](https://www.twilio.com/docs/glossary/what-is-gsm-7-character-encoding) page. Both were read on December 10, 2026.

1. A text made only of the GSM-7 basic set and its extension table is GSM-7. Accented letters in the basic set, such as "é" and "Ñ", stay GSM-7. One character outside it, such as "ç", "á", a curly apostrophe, or an emoji, makes the whole text UCS-2.
2. In GSM-7, a basic character takes one place. An extension character (`^ { } \ [ ~ ] |`, the euro sign, and a form feed) takes two.
3. A GSM-7 text of up to 160 places is one segment. A longer one is split into segments of 153 places, and an extension character is never split across two segments.
4. In UCS-2, each UTF-16 code unit takes one place, so most emoji take two.
5. A UCS-2 text of up to 70 places is one segment. A longer one is split into segments of 67 places, and an emoji's two code units are never split across two segments.

`test/sms/segments.test.ts` has a test for each rule, and checks that the per-conversation receipts blueprint's copy in `blueprints/per-conversation-receipts/src/meter.ts` counts the same segments.

### Conversation Intelligence characters

The Conversation Intelligence configuration runs its summary once a conversation ends. A call's conversation ends when the call ends ([docs/twilio-setup.md](twilio-setup.md#voice-conversations-close-when-the-call-ends)), so by the time the summary runs, every receipt in the conversation is written. That's why `intelligence_operator_characters` stays unmeasured on every receipt.

The webhook that delivers the summary does carry the size. Two real summaries on December 11, 2026 arrived about 2 seconds after their calls' receipts, and each operator result held `metadata.system.inputCharacters` and `outputCharacters`. The handler already stores the payload, so the database reads the counts from it:

- `intelligence_payload_operator_characters` adds up input and output characters over every operator result in a stored payload. It returns null when the payload has no result, or when any result lacks either count as a whole number, as on a seeded event, a form body, or a payload too large to store. `operatorCharactersOf` in `src/domain/operator-characters.ts` is its twin, and the costs stack suite runs both on the same cases.
- `intelligence_events.operator_characters` is a stored column computed from the payload.
- `intelligence_operator_cost` returns a firm's results received in a date range, by the firm's time zone, with their characters and their cost at the list price in effect on the day each arrived, input and output priced apart for a custom operator (see "The price list"). Like `cost_report`, it runs as the caller and refuses anyone but the firm's admins and supervisors.

We didn't estimate the characters from the conversation's text. The operator's input includes its own prompts, so the transcript alone undercounts it, and the measured count is available seconds later anyway. A result is matched to its firm through the conversation, and it's chosen by the day it arrived, which can differ from the day the conversation started when a call ends near midnight.

The webhook stores each operator result in a delivery as its own row. The first real delivery of custom operator results, on December 11, 2026, carried three results in one webhook, and before that fix the app folded them into one row named after the first operator's id. Nothing was lost, since the row kept the whole payload, and the readers add up every result in a row, so old and new rows price the same way.

## The price list

The price list is data in two places that a test keeps equal: `PRICE_LIST_VERSIONS` in `src/domain/prices.ts`, and the `price_list_versions` and `price_lines` tables, filled by the schema migration. Every active member of any firm can read the tables, since they hold public list prices and no firm's data.

Every price was read from the vendor's public pricing page on December 10, 2026. The list is versioned. Each version takes effect on a date, and each of its lines carries that date. A receipt is priced by the latest version in effect on the receipt's UTC date, and it stores that version's name. A new price means a new version, and old versions stay, so every receipt can still be explained.

Version `2026-12-10`, in effect from December 10, 2026:

| Item | Model | Price | Unit | Read | Source |
|---|---|---|---|---|---|
| Model input tokens | `claude-haiku-5-5` | $0.10 | Per million input tokens, prompts up to 100,000 tokens | December 10, 2026 | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Model output tokens | `claude-haiku-5-5` | $0.50 | Per million output tokens, prompts up to 100,000 tokens | December 10, 2026 | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Outbound SMS segment | Any | $0.0083 | Per segment, US | December 10, 2026 | [Twilio SMS pricing, US](https://www.twilio.com/en-us/sms/pricing/us) |
| Inbound SMS segment | Any | $0.0083 | Per segment, US | December 10, 2026 | [Twilio SMS pricing, US](https://www.twilio.com/en-us/sms/pricing/us) |
| Inbound call minute | Any | $0.0085 | Per minute to receive a call on a local US number | December 10, 2026 | [Twilio voice pricing, US](https://www.twilio.com/en-us/voice/pricing/us) |
| Conversation Relay minute | Any | $0.07 | Per minute | December 10, 2026 | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |
| Conversation Orchestrator ingestion | Any | $0.0002 | Per 1,000 characters | December 10, 2026 | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |
| Conversation Memory generation | Any | $0.0028 | Per 1,000 characters, input plus output | December 10, 2026 | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |
| Conversation Memory recall | Any | $0.007 | Per recall | December 10, 2026 | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |

Version `2026-12-11`, in effect from December 11, 2026, repeats every line above and adds four:

| Item | Model | Price | Unit | Read | Source |
|---|---|---|---|---|---|
| Model input tokens read from the prompt cache | `claude-haiku-5-5` | $0.01 | Per million cache hit and refresh tokens, prompts up to 100,000 tokens | December 10, 2026 | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Model input tokens written to the prompt cache | `claude-haiku-5-5` | $0.125 | Per million 5-minute cache write tokens, prompts up to 100,000 tokens | December 10, 2026 | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| Real-time transcription of a call | Any | $0.027 | Per minute of streaming Conversation Intelligence transcription, counted by the second | December 10, 2026 | [Twilio voice pricing, US](https://www.twilio.com/en-us/voice/pricing/us) |
| Conversation Intelligence language operators | Any | $0.005 | Per 1,000 characters of Twilio-authored operators, input plus output | December 10, 2026 | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |

The cache write price is for the 5-minute cache, which is the one the model adapter's cache breakpoint uses. The transcription price is Twilio's streaming (real-time) rate. The batch rate on the same page is $0.024 per minute. The usage records showed fractional minutes (4.52 for 5 transcriptions), so the receipt counts seconds and prices them per minute. Whether Twilio bills by the second or rounds each transcription isn't confirmed.

Version `2026-12-12`, in effect from December 12, 2026, repeats every line above and adds two for custom Conversation Intelligence language operators, the kind the supervision loop creates ([docs/supervision.md](supervision.md)):

| Item | Model | Price | Unit | Read | Source |
|---|---|---|---|---|---|
| Custom language operator input | Any | $0.002 | Per 1,000 input characters | December 11, 2026 | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |
| Custom language operator output | Any | $0.018 | Per 1,000 output characters | December 11, 2026 | [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) |

Twilio-authored operators, such as the summary, keep the `2026-12-11` line: $0.005 per 1,000 characters of input and output together.

A result doesn't say which kind of operator produced it. The app treats an operator as Twilio-authored when Twilio publishes its id, and as custom otherwise. Each stored result records why it got its kind in `intelligence_events.operator_kind_basis`: `twilio_published_id`, `created_by_app` when the app created the operator, or `assumed` for any other id. `intelligence_operator_cost` prices each result at its own kind's price and counts the assumed ones. Earlier versions have no custom operator price, so a custom operator's characters received before December 12, 2026 count as unpriced.

The first real custom operator results, after a reminder call on December 11, 2026, read 1,995, 2,202, and 1,962 input characters and wrote 22, 60, and 44. At the custom prices that's $0.012318 for 6,159 input characters plus $0.002268 for 126 output characters, $0.014586 in all. The Twilio-authored rate would have given $0.031425 for the same 6,285 characters, about twice as much. They arrived on December 11, so they count as unpriced. These figures are worked from the published prices, and no bill has been checked against them yet.

The list prices only the model the agent's manifest names, `claude-haiku-5-5`. The Anthropic page lists higher prices for Claude Haiku 5.5 prompts over 100,000 tokens. The manifest caps a turn at 12,000 tokens, so no request the agent makes reaches them, and they aren't listed. If `ANTHROPIC_MODEL` names another model, its tokens have no price line, and its receipts are marked partial.

## How a cost is computed

`receipt_cost` in the database and `computeReceiptCost` in `src/domain/costs.ts` follow the same steps, and a stack test runs both on a table of cases.

1. Make one line for each price item, in the order of the `price_item` enum: model input tokens, cache reads, cache writes, output tokens, outbound and inbound SMS segments, the inbound call minute, the Conversation Relay minute, transcription, Orchestrator ingestion, Memory generation, Memory recalls, and Conversation Intelligence operators.
2. Take the cache reads and writes out of the input tokens. The input line prices what's left. A cache figure that's null stays in the input line, at the input price.
3. Turn voice seconds into whole minutes, rounded up, for the call minute and the Conversation Relay minute. Transcription is priced by the second, at the per-minute price divided by 60.
4. Price each line as quantity times price, divided by the price's unit quantity, in micro-dollars. Round half up to a whole micro-dollar. All arithmetic is in integers.
5. Add the rounded lines for the total.
6. Mark the receipt partial when any line's figure is null (not measured), or when a figure above 0 has no price line in the version. Those lines cost 0. A figure of 0 with no price line costs 0 and leaves the receipt complete.

The breakdown groups the lines as model, messaging, voice, and the Conversations products (Conversation Relay, transcription, Orchestrator, Memory, and Conversation Intelligence).

Here's a text message turn worked through by hand. It used 2,480 input tokens, none from the cache, 118 output tokens, 1 segment each way, 151 characters through Orchestrator, and 520 characters of Memory generation.

| Line | Calculation | Micro-dollars |
|---|---|---|
| Input tokens | 2,480 × $0.10 ÷ 1,000,000 | 248 |
| Output tokens | 118 × $0.50 ÷ 1,000,000 | 59 |
| Outbound segment | 1 × $0.0083 | 8,300 |
| Inbound segment | 1 × $0.0083 | 8,300 |
| Orchestrator ingestion | 151 × $0.0002 ÷ 1,000, which is 30.2 | 30 |
| Memory generation | 520 × $0.0028 ÷ 1,000 | 1,456 |
| Total | | 18,393 |

That turn costs an estimated $0.018393 at list prices under either version. Without the Memory generation figure, as the SMS channel records it today, the total is 16,937, and the receipt is partial. It's partial for a second reason under version 2026-12-11, since Conversation Intelligence operators aren't measured either.

If 1,500 of those input tokens had been read from the prompt cache and 400 written to it, version 2026-12-11 prices the input as 580 uncached tokens (58), 1,500 cache reads (15), and 400 cache writes (50), so 123 in place of 248.

## What counts as a saved inspection

A saved inspection is an inspection the assistant kept from being missed. A receipt saves one when its appointment is an inspection that isn't cancelled today, and its outcome is one of these:

| Outcome | Also needs |
|---|---|
| `confirmed` | The appointment is still confirmed, or it was completed |
| `rescheduled` | Nothing more. The assistant moved it within policy. |
| `proposal_created` | The latest proposal on the appointment filed no later than the receipt is a move, and a supervisor approved it |

These never count: a handoff to a person, a turn that changed nothing (such as a clarifying question) on its own, an abandoned call, a proposal that's pending, declined, or expired, a cancellation (approved or not), a policy review, and a receipt with no appointment.

`savesInspection` in `src/domain/outcomes.ts` and `receipt_saves_inspection` in the database hold this rule, and a stack test checks them against each other on all 486 combinations of outcome, appointment, and proposal.

The `abandoned` outcome is a phone call that ended before the assistant ended it, with nothing more than no action recorded ([docs/voice-channel.md](voice-channel.md) says when). It was added in `supabase/migrations/20261211100001_receipt_outcome_abandoned.sql`. The cost report shows it on its own row, with the cost of the call, and it never counts as a saved inspection.

### How receipts group into conversations

Receipts belong to one conversation when they're in the same firm, for the same policyholder (through the receipt's claim), on the same channel, and each comes within 24 hours of the one before it. The 24 hours match how long the SMS channel carries a conversation's state between turns.

This grouping is the report's own, and it never reads a Twilio conversation id. Twilio Conversation Orchestrator now closes a call's conversation when the call ends, so two calls from one policyholder in a day are two Twilio conversations, with two summaries, and one conversation in the cost report. Under the earlier 30 minute callback window, a call back within the window joined the same Twilio conversation, which the report's grouping never depended on either.

A conversation saves an inspection when any of its receipts does. Its cost is the cost of every receipt in it, so the clarifying turns before a confirmation count toward the cost of that saved inspection. A conversation belongs to the day its first receipt was recorded, in the firm's time zone.

### Two definitions of cost per saved inspection

The report gives both, and labels each:

| Figure | Definition | What it answers |
|---|---|---|
| Cost per saved inspection, from the conversations that saved one | The total cost of the conversations that saved an inspection, divided by the number of distinct inspections they saved | What a conversation that worked cost |
| Cost per saved inspection, fully loaded | The total cost of every conversation in the period, divided by the number of distinct inspections saved | What the assistant cost for each inspection it saved, the conversations that saved nothing included |

Both are rounded half up to a micro-dollar. An inspection saved twice in a period counts once, and both conversations' costs count. The fully loaded figure is always the same or higher.

## The cost report

The cost report is the Ledger page of the firm console, at `/console/ledger`. One of its figure cards goes beyond the receipts: the estimated cost with the Conversation Intelligence operators measured after the end, and how many characters that adds. It reads `intelligence_operator_cost` with the reader's own session, so row-level security scopes it to the reader's firm.

Admins and supervisors can open the Ledger, and its link shows only for them. Viewers and adjusters get a 403 page, and `cost_report` refuses them in the database with `42501`.

The page calls `cost_report` with the reader's own firm id, on the reader's own session. The function runs as the caller, so row-level security scopes every receipt, claim, appointment, and proposal it reads to the reader's firm. For a chosen date range it shows these figures, each labeled as an estimate at list prices:

- The number of conversations, their total cost, and the cost per conversation
- The number of saved inspections, the cost of the conversations that saved them, and both costs per saved inspection
- What the estimates leave out
- Receipts and cost by outcome
- The count and share of receipts with partial usage, with a note on every total that includes one
- The price list versions that priced the receipts, with their dates

A second page, `/console/ledger/method`, shows the method, what receipts leave out, the comparison with the real account above, and the full price list with sources and dates.

The web app shows one firm's data on every page, this one included. The operator's total across firms is `cost_report_all_firms`, a database function only the service role can call. No page calls it, and no API role can. It returns each firm's report and the sums, both costs per saved inspection, and each firm's conversations are chosen by dates in that firm's own time zone. The costs stack suite checks that it sums the per-firm reports and that admins, supervisors, the agent, and anonymous callers are refused.

## What a conversation cost on real calls

These figures come from eight demonstration calls, of which two still have receipts. They show the method with its first numbers, and they aren't a benchmark. Twilio's bill doesn't include model tokens, and the receipts do.

| Figure | Per call | How it's computed |
|---|---|---|
| Twilio's bill as charged, with the sentiment rule on for part of the period | $0.497034 | $3.479240 ÷ 7 billed calls |
| Twilio's bill without the operator line | $0.148463 | $1.039240 ÷ 7 |
| Twilio's bill with one measured summary in place of the operator line | $0.160633 | $0.148463 + $0.012170, the average of the two measured summaries |
| Receipts at the end of the conversation, the two stored calls | $0.145703 | $0.193510 and $0.097895, averaged |
| Receipts plus the operators measured after the end, the two stored calls | $0.157873 | $0.208640 and $0.107105, averaged |

With real-time operators off, the bill's figure ($0.160633) and the receipts with the after-end operators ($0.157873) are within $0.003 a call. Conversation Relay minutes are most of it.

### Cost per saved inspection

Neither stored call counts as a saved inspection under the rule above. Both ended with a handoff to a person, which never counts, even though one summary says the caller confirmed an inspection first. The usage records can't say which calls saved one either. So the cost per saved inspection here is the cost per conversation divided by an assumed share of conversations that save one, and the share is yours to change:

| Share of conversations that save an inspection | At $0.160633 a call (summary only) | At $0.497034 a call (as billed) |
|---|---|---|
| 25% | $0.64 | $1.99 |
| 50% | $0.32 | $0.99 |
| 75% | $0.21 | $0.66 |

Once a period has real conversations with real outcomes, the cost report's two figures replace this table.

## The value of a saved inspection

The value of a saved inspection is an assumption. Nothing in this repository measures it. Here's one way to set it, with each line something you can replace with your own figure:

| Assumption | Value |
|---|---|
| Adjuster time lost to a missed inspection, driving and waiting | 1.5 hours |
| Adjuster's loaded cost per hour | $60 |
| Office time to rebook the visit | 0.25 hours |
| Office staff's loaded cost per hour | $32 |
| Value of one saved inspection | 1.5 × $60 + 0.25 × $32 = $98 |

A worked example: an adjuster's policyholders have 60 conversations with the assistant in a month, and 6 of them (10%) save an inspection. The saved inspections are worth 6 × $98 = $588. The conversations cost 60 × $0.160633 = $9.64 with the summary-only setup, or $29.82 at the as-billed rate. The cost per saved inspection is $1.61. At $98 a saved inspection and $0.160633 a conversation, the assistant covers its Twilio cost if 1 conversation in 610 saves an inspection.

## Keeping operator cost in check

Real-time operators are off. Setup creates the summary rule on `CONVERSATION_END` only, unless `.env` sets `TWILIO_INTELLIGENCE_REALTIME_SENTIMENT=true` ([docs/twilio-setup.md](twilio-setup.md)). On the bill above, the end-of-conversation summary cost $0.009210 to $0.015130 a call, about 8% of a call's Twilio cost. A firm that wants to cap it can do these things:

- Keep every operator on the `CONVERSATION_END` trigger. If live analysis is needed, use Twilio's "Every N communications" trigger, which [Define rules](https://www.twilio.com/docs/conversations/intelligence/define-rules) describes as a way "to reduce costs when you don't need analysis on every utterance."
- Count operators per rule. Each one is its own execution and pays for the whole transcript, so a second end-of-conversation operator roughly doubles the cost.
- Leave Conversation Memory and Enterprise Knowledge off as operator context unless an operator needs them, since they add tool definitions to every execution's input.
- Set a Twilio [usage trigger](https://www.twilio.com/docs/usage/api/usage-trigger) on the operators' usage category with a daily amount, so Twilio calls a webhook when the day's spend passes it. This repository doesn't create one.
- Run `make usage-report STORE=1` daily and watch the difference column, which shows spend that neither the receipts nor the after-end figure explains.

Longer calls cost more per summary, because the transcript is the input. A result's `inputTruncated` flag says when the transcript didn't fit the operator's model.

## What isn't measured yet

- Conversation Intelligence operator characters on the receipt itself. They're measured a few seconds after the end, from the webhook, and the ledger adds them.
- Conversation Memory generation characters. The Worker can't see them, so every receipt is partial, and only the usage records show them.
- The prompt cache, whenever one model call in a turn didn't report it. That turn's cache figures are null.
- Orchestrator ingestion is counted from the text the Worker sees. On the example day, the usage records showed 5 thousand characters for about 8 minutes of calls.
- SMS segments are estimated from the text. Twilio's count for a real message may differ, for example when Twilio's Smart Encoding replaces a character before sending.
- Call minutes. The receipt rounds each call up to whole minutes for the call and Conversation Relay lines. The two-day bill fits Twilio rounding the same way per call, but Twilio's pages don't say so.
- What the usage records' count column means for Conversation Intelligence and Orchestrator ingestion.

The price list also leaves out carrier fees, number fees, and Memory profile fees. A custom operator's characters received before December 12, 2026 have no price, because the custom operator lines start with version `2026-12-12`.

## Seeded figures

The seed gives every receipt synthetic usage and records it through `receipt_write`, so the same `receipt_cost` prices it with the version in effect on the seed day. No seeded receipt measures Conversation Intelligence operators, so every seeded receipt is partial. After a fresh seed on or after December 11, 2026, the report shows these synthetic figures for each firm:

| Firm | Saved inspections | Cost of the conversations that saved them | Cost per saved inspection, from those conversations | Cost of every conversation | Cost per saved inspection, fully loaded |
|---|---|---|---|---|---|
| Harbor Ridge Adjusting | 3 | $0.090324 | $0.030108 | $0.438110 | $0.146037 |
| Blue Heron Claims | 2 | $0.073302 | $0.036651 | $0.115483 | $0.057742 |
| Quillfen Mutual claims office | 2 | $0.043809 | $0.021905 | $0.338008 | $0.169004 |
| Corrowind Independent Agents | 3 | $0.267704 | $0.089235 | $0.293004 | $0.097668 |

These are estimates at list prices on synthetic conversations. Corrowind's first figure is higher because one of its saved inspections came from a seeded phone call, and Conversation Relay minutes and transcription cost more than text messages. Harbor Ridge's and Quillfen Mutual's fully loaded figures are higher because each has a seeded call that saved nothing.

## Where it lives

| File | Contents |
|---|---|
| `src/domain/prices.ts` | The price list and version lookup |
| `src/domain/costs.ts` | The cost function, its rounding, and the breakdown |
| `src/domain/outcomes.ts` | The saved-inspection rule, the grouping rule, and the report summary |
| `src/channels/sms/records.ts` | The usage and timing the SMS channel passes to `receipt_record` |
| `src/views/costs.ts` and `src/ui/costs.tsx` | The report's read model and pages |
| `src/domain/operator-characters.ts` | The reader for the Conversation Intelligence characters in a stored webhook payload |
| `scripts/twilio/usage-report.ts` | The comparison with Twilio's usage records, and the daily reconciliation it stores |
| `supabase/migrations/` | The price list tables and rows in the schema, their read policies, `receipt_cost`, `receipt_record`, `receipt_write`, `receipt_saves_inspection`, `cost_report`, and `cost_report_all_firms`. `20261215120001_operator_characters_and_usage_reconciliation.sql` adds the operator characters, `intelligence_operator_cost`, and `usage_reconciliations`. |

## Run the tests

The unit tests in `test/costs.test.ts` check the price list, the cost function with hand-computed examples, the saved-inspection rule, the grouping, and the seeded figures. `test/operator-characters.test.ts` checks the payload reader on the cases in `test/operator-payload-cases.ts`. `test/twilio/usage-report.test.ts` checks the usage report against the example day, the seeded receipts it leaves out, the characters measured after the end, and the rows `--store` writes.

```sh
npm test
```

The costs stack suite (`test/stack/costs.test.ts`) checks the SQL twins against the TypeScript ones, every stored receipt's cost, each firm's report, who can read it, and the operator's total. It runs with the other stack suites.

```sh
npm run test:stack
```
