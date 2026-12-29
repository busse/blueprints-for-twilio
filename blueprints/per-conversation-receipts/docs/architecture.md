# Architecture

This page shows the parts of the receipts pattern, what a receipt holds, and how the meter plugs into a platform blueprint. The [README](../README.md) has the overview, and the [write-up](../WRITEUP.md) explains each decision. The receipts price usage of Twilio Conversation Orchestrator, Twilio Conversation Memory, and SMS, and the model's tokens.

This project is independent and is not affiliated with or endorsed by Twilio.

## Components

| Component | File | What it does |
|---|---|---|
| Outcomes | `src/outcomes.ts` | Lists how a conversation can end, and which endings count as a success |
| Meter | `src/meter.ts` | Counts one conversation's usage and timing as it happens, keeps unknown figures null, and estimates SMS segments |
| Price list | `src/prices.ts` | Every version of the list, each line with its source and the date it was read, and the version in effect on a date |
| Cost function | `src/costs.ts` | Prices usage under one version, line by line, in whole micro-dollars, and marks a receipt partial |
| Open conversations | `src/open-conversations.ts` | Saves the meter's figures between texts, and turns the last text into the receipt |
| Receipt store | `src/receipts.ts` | Writes one receipt per conversation to D1, and reads receipts back by date |
| Report | `src/report.ts` | Cost per outcome and per saved appointment, as recorded or re-estimated under any version |
| Tables | `migrations/` | The receipts table, its CHECKs, and the triggers that refuse updates and deletes, and the table of open conversations |
| Usage report | `scripts/usage-report.ts` | Compares receipts with a file of Twilio usage records, by product |

## What a receipt holds

| Column | What it holds | Can be null |
|---|---|---|
| `conversation_id`, `appointment_id`, `outcome` | Which conversation, which appointment it was about, and how it ended | Appointment only |
| `channel` | Always `sms` in this blueprint | No |
| `started_at`, `ended_at`, `turns`, `model_ms` | When it started and ended, how many texts came in, and the time spent waiting on the model | No |
| `model_name`, `input_tokens`, `output_tokens` | The model, and its tokens over every call. Input counts the cache's reads and writes too. | The tokens, when the conversation was already open before metering began |
| `cache_read_tokens`, `cache_write_tokens` | The part of the input read from and written to the prompt cache | Yes, when any call didn't report it, or the conversation was already open |
| `outbound_segments`, `inbound_segments` | SMS segments each way, estimated from the text | Inbound, when the channel didn't have a text. Both, when the conversation was already open |
| `orchestrator_characters` | Characters Conversation Orchestrator ingested, in and out, as Unicode code points | Yes, with the inbound segments. 0 when the project passes `usesConversationOrchestrator: false` from the conversation's first text |
| `memory_recalls` | Conversation Memory recalls | Yes, when the conversation was already open |
| `price_list_version`, `estimated_cost_micro_usd`, `cost_partial`, `cost_lines` | The estimate when the conversation ended, and each line with its status | No |

## The flow of one conversation

```mermaid
sequenceDiagram
    participant Turn as Platform turn handler
    participant Text as meterText
    participant D1
    loop each text
        Turn->>Text: conversation, and a function that counts this text
        Text->>D1: Read the saved figures and their version
        Text->>Text: Add this text's usage
        Text->>D1: Save, if the version is still the one it read
    end
    Turn->>Text: the last text, with the outcome and appointment
    Text->>Text: Version in effect on the end date, then estimateCost
    Text->>D1: INSERT the receipt and DELETE the saved figures, in one batch
```

If another text was saved first, `meterText` reads the figures again and counts the text on top of them.

## How the meter plugs into a platform blueprint

The [Twilio Agent Connect on Cloudflare Workers](../../agent-connect-on-workers/) blueprint answers each text in `src/sms.ts`, inside the SDK's `onMessageReady` callback. A conversation there spans several webhooks, so `meterText` keeps the figures in a D1 table between them. This sketch shows where the call goes:

```ts
// For one inbound text, after the platform has verified the webhook.
const started = Date.now();
const response = await callModel(conversationSoFar); // your model call
const milliseconds = Date.now() - started;
await smsChannel.sendResponse(session, response.text);
try {
  await meterText(
    environment.RECEIPTS,
    { conversationId, modelName, startedAt },
    (meter) => {
      meter.inboundText(message);
      meter.modelCall(response.usage, milliseconds); // the usage exactly as the provider reported it
      meter.outboundText(response.text);
      // meter.memoryRecall();  once for each Conversation Memory recall you made
    },
    outcome === null ? null : { appointmentId, outcome, endedAt: new Date() },
  );
} catch (error) {
  console.error("this text wasn't metered", error); // the reply is already sent, so don't fail the webhook
}
```

`meterText` can run that function more than once, when another text is saved first. So call the model and send the reply before it, and only count inside it. The function must not be async. The start time counts on the first text only, and the model's name has to stay the same, because a receipt prices one model. If your project doesn't use Conversation Orchestrator, add `usesConversationOrchestrator: false` beside the model's name.

Catch the error, as the sketch does. An error that reaches the platform's webhook handler becomes a failed webhook, Twilio sends the text again, and the customer gets a second reply.

This wiring hasn't been built or run in the platform blueprint. The blueprint's own conversation (`scripts/chat.ts`) makes the same call from a stand-in model, on your machine. [adopting.md](adopting.md#keep-the-meters-figures-between-texts) has the cases to plan for.

## The local path

`local/database.ts` opens a D1 database through Miniflare, the local runtime for Workers, and applies the migrations once each. The commands keep it in `.wrangler/state/d1`, and the tests use one in memory. Nothing in the local path sends a network request.
