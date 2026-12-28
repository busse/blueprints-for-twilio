# Architecture

This page shows the parts of the receipts pattern, what a receipt holds, and how the meter plugs into a platform blueprint. The [README](../README.md) has the overview, and the [write-up](../WRITEUP.md) explains each decision. The receipts price usage of Twilio Conversation Orchestrator, Twilio Conversation Memory, and SMS, and the model's tokens.

This project is independent and is not affiliated with or endorsed by Twilio.

## Components

| Component | File | What it does |
|---|---|---|
| Meter | `src/meter.ts` | Counts one conversation's usage and timing as it happens, keeps unknown figures null, and estimates SMS segments |
| Price list | `src/prices.ts` | Every version of the list, each line with its source and the date it was read, and the version in effect on a date |
| Cost function | `src/costs.ts` | Prices usage under one version, line by line, in whole micro-dollars, and marks a receipt partial |
| Receipt store | `src/receipts.ts` | Writes one receipt per conversation to D1, and reads receipts back by date |
| Report | `src/report.ts` | Cost per outcome and per saved appointment, as recorded or re-estimated under any version |
| Table | `migrations/0001_receipts.sql` | The receipts table, its CHECKs, and the triggers that refuse updates and deletes |
| Usage report | `scripts/usage-report.ts` | Compares receipts with a file of Twilio usage records, by product |

## What a receipt holds

| Column | What it holds | Can be null |
|---|---|---|
| `conversation_id`, `appointment_id`, `outcome` | Which conversation, which appointment it was about, and how it ended | Appointment only |
| `channel` | Always `sms` in this blueprint | No |
| `started_at`, `ended_at`, `turns`, `model_ms` | When it started and ended, how many texts came in, and the time spent waiting on the model | No |
| `model_name`, `input_tokens`, `output_tokens` | The model, and its tokens over every call. Input counts the cache's reads and writes too. | No |
| `cache_read_tokens`, `cache_write_tokens` | The part of the input read from and written to the prompt cache | Yes, when any call didn't report it |
| `outbound_segments`, `inbound_segments` | SMS segments each way, estimated from the text | Inbound, when the channel didn't have a text |
| `orchestrator_characters` | Characters Conversation Orchestrator ingested, in and out, as Unicode code points | Yes, with the inbound segments |
| `memory_recalls` | Conversation Memory recalls | Yes, though this meter always counts them |
| `price_list_version`, `estimated_cost_micro_usd`, `cost_partial`, `cost_lines` | The estimate when the conversation ended, and each line with its status | No |

## The flow of one conversation

```mermaid
sequenceDiagram
    participant Turn as Platform turn handler
    participant Meter
    participant Store as recordReceipt
    participant D1
    Turn->>Meter: createMeter(model, start time)
    loop each text
        Turn->>Meter: inboundText(text)
        Turn->>Meter: modelCall(provider usage, milliseconds)
        Turn->>Meter: outboundText(reply)
    end
    Turn->>Meter: finish(end time)
    Turn->>Store: outcome, appointment, metered usage
    Store->>Store: Version in effect on the end date, then estimateCost
    Store->>D1: INSERT, once
```

## How the meter plugs into a platform blueprint

The [Twilio Agent Connect on Cloudflare Workers](../../agent-connect-on-workers/) blueprint answers each text in `src/sms.ts`, inside the SDK's `onMessageReady` callback. A conversation there spans several webhooks, so the meter's figures have to live somewhere between them, such as a Durable Object per conversation or a row of running totals. This sketch keeps them in a Durable Object named by the conversation id, and records the receipt when a turn ends the conversation:

```ts
// Inside the conversation's Durable Object, for one inbound text.
meter.inboundText(message);
const started = Date.now();
const response = await callModel(conversationSoFar);  // your model call
meter.modelCall(response.usage, Date.now() - started); // the usage exactly as the provider reported it
meter.outboundText(response.text);
await smsChannel.sendResponse(session, response.text);
if (outcome !== null) {
  await recordReceipt(environment.RECEIPTS, { conversationId, appointmentId, outcome, metered: meter.finish(new Date()) });
}
```

The meter keeps its figures in memory, inside the functions `createMeter` returns, and has no way to save or restore them before `finish`. To carry a meter across webhooks, you'd add a way to save and restore its figures, which this blueprint doesn't have yet. [adopting.md](adopting.md#keep-the-meters-figures-between-texts) says what to save and which cases to plan for. This wiring hasn't been built or run. The blueprint's own conversation (`local/assistant.ts`) feeds the same meter from a stand-in model.

## The local path

`local/database.ts` opens a D1 database through Miniflare, the local runtime for Workers, and applies the migrations once each. The commands keep it in `.wrangler/state/d1`, and the tests use one in memory. Nothing in the local path sends a network request.
