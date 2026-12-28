# Twilio setup

`make setup-twilio` creates the Twilio resources that the Twilio Agent Connect SDK needs for each firm, through the Twilio API, and writes each resource id to `.env` as soon as Twilio returns it. It also creates a webhook signing key, so Twilio signs this app's webhooks with a secret of its own and the app never needs the account auth token.

The scripts ran against a real Twilio account on December 10, 2026, before the signing key step existed. Everything they do is also tested against a fake Twilio API. Those runs turned up two requirements, covered in "Before you start." They also showed a 32-character limit on resource names, and that a standard API key can't read its own record, which Twilio documents. "What a real account has confirmed" lists what the runs settled and what's still open. The signing key step ran against a real account the same day, as "What a real account has confirmed" lists.

## Before you start

You need three things before the first `make setup-twilio`:

- An API key and secret in `.env`, or the account auth token so setup can create a key
- The Predictive and Generative AI/ML Features Addendum, accepted in the Twilio Console
- A public HTTPS host name that Twilio can send webhooks to

Setup prints the same list at the start of every run. "Choose how to start" explains the credentials. The other two are below.

### Accept the AI/ML addendum

Twilio's Predictive and Generative AI/ML Features Addendum covers Twilio Conversation Intelligence, Twilio Conversation Memory, Enterprise Knowledge, Twilio Conversation Orchestrator, and Twilio Conversation Relay. Until the account accepts it, the first create call answers HTTP 401 with this message:

```text
Terms of service have not been accepted. Please accept the required terms of service before using this endpoint.
```

To accept it:

1. Open the Twilio Console.
2. Go to Orchestration, then Conversation Intelligence, then Intelligence configurations. The Console shows an "AI/ML Features" page.
3. Select the checkbox, then select **Save**.
4. Wait a few moments. The Console says the services can take a little while to become available.

The page says that to opt out later, you contact Twilio support.

The scripts report this response as its own error, with the steps above, and exit with status 1. They never treat it as a rejected credential, so it never leads to a retry with the auth token, even when you allow one. Once you've saved, run the same command again. It continues from the step that stopped.

### Get a public HTTPS host

Twilio checks the webhook URLs in a Conversation Intelligence configuration when you create it. A URL on a host that isn't a public HTTPS address is refused with HTTP 400:

```text
Action url validation failed: url 'https://placeholder.example.com/intelligence-webhook' must be a public HTTPS URI
```

Setup used to create the configuration with a placeholder host, `placeholder.example.com`, and point it at the real host later. That host doesn't resolve in DNS, so Twilio now refuses it. Setup sends a real host in every webhook URL instead. That's either the host name of a tunnel to your local server, such as one from ngrok or Cloudflare Tunnel, or the host where the app is deployed.

Pass the host with `DOMAIN`:

```sh
make setup-twilio DOMAIN=<public-host>
```

To run locally, use these in order, each long-running one in its own terminal:

1. `make dev` starts the Worker on port 8787 with the values in `.env` and `.dev.vars`.
2. `make tunnel` starts a Cloudflare quick tunnel to that port and prints its public host. It needs `cloudflared`, and says how to install it when it's missing.
3. `make setup-twilio DOMAIN=<host>` the first time, or `make update-webhooks DOMAIN=<host>` when the tunnel comes back with a new host.

`make dev` reads `.env` at start, so restart it after setup writes new values, such as the signing key.

Setup writes it to `TWILIO_VOICE_PUBLIC_DOMAIN` in `.env` before its first request, and later runs read it from there. Before any request, it checks that the value is a bare host name, with no `https://`, port, or path. It refuses `localhost`, IP addresses, and the names set aside for examples and tests: `example.com`, `example.org`, `example.net`, and anything ending in `.example`, `.test`, `.invalid`, or `.localhost`. With no host at all, it stops, explains why, and makes no call.

Setup uses the host for the Conversation Intelligence webhooks, for each Conversation Configuration's status callback, and for the webhook signing rule. We don't know yet whether Conversation Orchestrator checks its status callback the same way, so setup never sends a placeholder there either. We also don't know exactly what "public HTTPS URI" requires: a host that resolves, a host that answers, or only one that isn't private. A tunnel that's running meets all three.

The Worker answers all three webhooks these scripts set. `POST /webhook` is the SMS channel ([docs/sms-channel.md](sms-channel.md)), `POST /twiml` is the voice channel ([docs/voice-channel.md](voice-channel.md)), and `POST /intelligence-webhook` takes Twilio Conversation Intelligence results (see "The Conversation Intelligence webhook"). The voice channel has run five conversations on six real calls on December 10, 2026, two more calls on December 11, 2026, and three more on December 24, 2026 ([docs/voice-channel.md](voice-channel.md)). The Conversation Intelligence handler stored its first real result, an end-of-conversation summary, on December 11, 2026. The SMS channel has run against fakes only. They read the same `.env` names for each firm, `TWILIO_CONVERSATION_CONFIGURATION_ID_<FIRM>` and `TWILIO_PHONE_NUMBER_<FIRM>`, as Worker variables, along with the account SID, the API key, and the signing key.

## The Conversation Intelligence webhook

Twilio's documentation now has two generations of Conversation Intelligence. The older one is titled [Conversation Intelligence (classic)](https://www.twilio.com/docs/conversation-intelligence-classic). These scripts use the newer one, documented under [Conversation Intelligence](https://www.twilio.com/docs/conversations/intelligence) with the other Conversations products: its Intelligence configurations, rules, and the v3 operators API (`https://intelligence.twilio.com/v3/`). We read both pages on December 11, 2026. The newer pages say Conversations products are available only in the new Twilio Console.

Setup creates one Conversation Intelligence configuration that every firm's Conversation Configuration uses. By default it has one rule, a summary when a conversation ends, which posts to `https://<public-host>/intelligence-webhook`. On the real calls of December 10, 2026, the configuration also had a rule that ran sentiment on every message, and 35 of its posts arrived during one 65 second call, the first conversation. The Worker had no route for the path then, so each one went to the web app and got a redirect to sign-in. `src/channels/intelligence/` now answers it.

That many posts for one short call is documented behavior. Twilio Conversation Relay writes each text-to-speech fragment as its own communication, so a rule that runs on every communication runs several times for each reply the assistant speaks. "Voice conversations close when the call ends" quotes Twilio's page.

### Real-time sentiment is off by default

A rule with a `COMMUNICATION` trigger runs its language operator on every message of every conversation, and Conversation Intelligence bills each run by the character. The account's usage records for that day showed what it costs. At about 9:45pm on December 10, 2026, they showed $2.92 for the day, of which Conversation Intelligence language operators were $2.36 (81%). The four conversations up to then averaged about $0.73 each. Real-time sentiment was then turned off, leaving only the summary, and one more call followed, an 84-second call that cost $0.194. By about 9:50pm the day's total was $3.11, with Conversation Intelligence still at $2.36. [docs/receipts-and-costs.md](receipts-and-costs.md) has the full comparison.

So setup creates the summary rule only. To have it create the real-time sentiment rule too, set this in `.env` before the first `make setup-twilio`:

```sh
TWILIO_INTELLIGENCE_REALTIME_SENTIMENT=true
```

Setup then prints a warning with the figures above. `make update-webhooks` keeps every rule the configuration has and only moves the webhooks. It warns when one of them runs on every message.

To add or remove the rule on a configuration that already exists, run one of these. Each reads the configuration, keeps every other rule, and writes it back only when something changed. `DRY_RUN=1` prints the plan and sends no request.

```sh
make intelligence-rules REALTIME=off
make intelligence-rules REALTIME=on
make intelligence-rules REALTIME=off DRY_RUN=1
```

`REALTIME=off` removes every rule whose trigger runs on each message, whatever its name. `REALTIME=on` adds the "Real-time sentiment" rule when no rule runs on every message. Both put every webhook on `TWILIO_VOICE_PUBLIC_DOMAIN`, as `make update-webhooks` does, and use the API key.

To see what an account was billed against what the app's receipts say, run `make usage-report` ([docs/receipts-and-costs.md](receipts-and-costs.md)).

Twilio doesn't document the payload's shape, and only a few real deliveries have arrived, all on December 11, 2026: end-of-conversation summaries, and one delivery with the three supervision operators' results. So the handler doesn't rely on one shape:

1. It checks the signature the way the SMS webhook does, with the signing key or the auth token. A URL with `bodySHA256` is checked as a JSON webhook, and any other request as a form webhook. The `webhook.signature` line shows which secret signed it, and a refusal (403) writes `intelligence.refused` with the form it was checked as.
2. It answers every verified request with 200, so Twilio doesn't retry.
3. It writes one `intelligence.received` line that lists the body's key paths and value types, sorted and capped, with the format and size. It never logs a value, and a key that doesn't look like a field name is written as `<key>`. Each real call shows the payload's shape in this line.
4. It finds the firm from `channel_conversations` only. The configuration is shared, so the request itself can't name the firm. The handler reads the conversation id from a few plausible places (`conversationId`, `data.conversationId`, and a few others), then signs in as each configured firm's agent account and asks whether that firm's channels recorded the conversation. Nothing in the conversation's text is read for this.
5. When exactly one firm recorded it, the handler stores each operator result in the delivery as its own row in `intelligence_events` through `intelligence_event_record`, under that firm's agent session, once per event id (or per hash of the body when it has no id). Each row records the operator's kind, Twilio-authored or custom, and why ([docs/receipts-and-costs.md](receipts-and-costs.md#the-price-list)). The first real delivery with several results, on December 11, 2026, came before that split and was stored as one row named after the first operator's id. Nothing was lost.

An event is dropped, with an `intelligence.unrouted` line that gives the reason, when the body isn't JSON it can read, when it names no conversation id, a malformed one, or two different ones, when no firm's channels recorded the conversation, when more than one did, when a firm's lookup failed and no other firm had it, or when no firm is configured. The log names where the id was found and its type prefix (such as `conv`), never the id. An event that was routed but couldn't be stored writes `intelligence.store_failed`. Each of these was already answered with 200.

For a summary in the shape the Agent Connect SDK's own processor reads, the line is:

```json
{"event":"intelligence.received","signed_as":"json_body_hash","body_format":"json","body_bytes":613,"root":"object","structure":["accountId:string","conversationId:string","intelligenceConfiguration.friendlyName:string","intelligenceConfiguration.id:string","intelligenceConfiguration:object","memoryStoreId:string","operatorResults:array","operatorResults[].dateCreated:string","operatorResults[].id:string","operatorResults[].operator.id:string","operatorResults[].operator.name:string","operatorResults[].operator:object","operatorResults[].outputFormat:string","operatorResults[].referenceIds:array","operatorResults[].referenceIds[]:string","operatorResults[].result.summary:string","operatorResults[].result:object","operatorResults[]:object"],"structure_truncated":false}
```

Admins and supervisors see the stored results on the Conversations page (`/console/conversations`). The summary and the stored payload can hold conversation text, so no other role can read them.

### The supervision operators

`make supervision-operators` creates the three custom language operators the supervision loop reads, writes each id to `.env` (`TWILIO_SUPERVISION_OPERATOR_THIRD_PARTY`, `TWILIO_SUPERVISION_OPERATOR_AVAILABILITY`, and `TWILIO_SUPERVISION_OPERATOR_FOLLOW_THROUGH`), and sets a "Supervision review" rule on the shared configuration that runs them when a conversation ends. Every other rule is kept, and no rule runs on every message. Run it after `make setup-twilio` and `make update-webhooks`, and add `DRY_RUN=1` to see the plan first. It's tested against a fake Twilio API, and on December 11, 2026 it created the three operators (Third-party availability, Availability before rebooking, and Assistant follow-through) on a real account, set to run when a conversation ends. Their first results arrived that afternoon, in one webhook 3 seconds after a reminder call's receipt, together with the summary for the same conversation. The webhook reads them and may raise a flag ([docs/supervision.md](supervision.md)). That call moved no visit, so none was raised.

```sh
make supervision-operators DRY_RUN=1
make supervision-operators
```

## Voice conversations close when the call ends

Each firm's Conversation Configuration sets the voice channel's `statusTimeouts` to `null`, so Twilio Conversation Orchestrator closes a call's conversation as soon as the call ends. The text channels keep their timeouts (SMS goes inactive after 2 minutes and closes after 3, RCS after 10 and 15).

### What Twilio's page says

Twilio's [Conversation lifecycle](https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle) page (dated September 28, 2026, read at 5:37am Eastern on December 11, 2026) gives two patterns for voice:

> Close immediately when the call ends (recommended): set `"statusTimeouts": null` on the voice channel. The conversation closes when the transcription stream ends.

> Allow a callback window: set short timeouts, for example `{"inactive": 5, "closed": 30}`. A follow-up call within the window reopens the conversation and resets the timers.

On how a voice call becomes communications, the same page says:

> When you use Conversation Relay, each TTS fragment is written as a separate communication, not one communication per complete agent response. A single agent utterance might produce three to five communications depending on how the TTS engine chunks the text.

It lists the effects, among them "Intelligence operators with the `COMMUNICATION` trigger fire per-fragment (cost multiplier)" and "Webhook handlers (`statusCallbacks`) receive more events than anticipated," and says: "If you need per-turn analysis rather than per-fragment, use the `CONVERSATION_END` trigger on intelligence operators instead of `COMMUNICATION`."

Two linked pages settle the rest. The [core concepts](https://www.twilio.com/docs/conversations/orchestrator/concepts/core) page says "Configuration updates only apply to newly created conversations." The [define rules](https://www.twilio.com/docs/conversations/intelligence/define-rules) page says the "On conversation end" trigger "Starts once when the conversation is closed." We read both at the same time as the lifecycle page.

### What the earlier setup did

The earlier setup set voice to `{ inactive: 5, closed: 30 }`, the callback window. It was adapted from a public reference project (see `PROVENANCE.md`), and it didn't follow the page's recommendation. That had two effects during testing:

- The summary rule runs when a conversation closes, which came 30 minutes after the last communication. No end-of-conversation result reached the app during testing.
- A second call from the same number within the window joined the first call's conversation.

The many webhooks per call and the cost of real-time sentiment, which earlier pages reported as findings, are also documented on the same page, as quoted above.

### The options and the choice

| Option | Voice `statusTimeouts` | Cost | When the summary arrives | A caller who calls back |
|---|---|---|---|---|
| Close when the call ends (Twilio recommends it, and we chose it) | `null` | One summary run per call. Each call's words are read once. | When the call's transcription stream ends | Gets a new conversation, with its own summary |
| Callback window (the earlier setup) | `{ inactive: 5, closed: 30 }` | One summary run for every call inside the window, over all their words | 30 minutes after the last communication | Within 30 minutes, joins and reopens the same conversation. Later, gets a new one. |

The cost column follows from the trigger's definition. Nobody has measured it. Either way, an end-of-conversation summary runs once per conversation, so the callback window saves a summary's output only when a caller calls back within it.

We checked where the app could depend on the old behavior before choosing:

- A conversation that starts by text and continues by voice. The configuration groups by participant addresses and channel type, so a text and a call were always two conversations. The app carries the caller's state between them in `conversation_states`, keyed by the firm and the caller's number, and never by a conversation id. Closing voice conversations early changes nothing here, and the text channels keep their own timeouts.
- An outbound reminder call. The Agent Connect SDK creates the call's conversation before the call is answered, and it closes when the call ends, like an incoming call's. A policyholder who calls back after a reminder gets a new conversation. Reminders tie each call to its attempt by `CallSid`, never by conversation id.
- A call that reconnects after its Durable Object restarts. The first conversation may close when the socket drops, so the reconnected call can get a second conversation id. The call records both for the routed firm with the same `CallSid`, and keeps its history and one receipt. `test/channels/voice/call-session.test.ts` covers it.

So the choice is the recommended one, for voice only. The configuration allows a choice per channel, and the text channels keep theirs.

### What to expect now

- The end-of-conversation summary, and the supervision operators' results, arrive shortly after a call ends, in place of 30 minutes later. Twilio's page gives no figure for how soon. On a real call on December 11, 2026, the summary arrived 2 seconds after the call's receipt was written.
- Every call is its own conversation, so the Conversations page and `channel_conversations` show one row per call, each with its own `CallSid`.
- Conversation Orchestrator still sends one event to `POST /webhook` for each communication: each piece of the caller's speech and each text-to-speech fragment of the assistant's replies, so expect dozens for a short call (38 in the first 65 second conversation on December 10, 2026). It also sends a status change when the conversation closes. The SMS channel ignores events that aren't SMS.
- A Conversation Intelligence rule with the `COMMUNICATION` trigger runs on every fragment, three to five times per spoken reply by Twilio's figure. That's why real-time sentiment was 81% of the day's spend on December 10, 2026, and why setup leaves it off.
- A call with no speech at all, such as an immediate hang-up, creates no communication. The page warns that such a conversation "remains `ACTIVE` indefinitely" whatever the timeouts, and a later call from the same number may join it. The app doesn't close those conversations itself yet.

### Apply it to an account that already has the resources

`make setup-twilio` creates new configurations with the setting. For configurations that exist, `make update-webhooks` sets it. It reads each firm's configuration, prints what voice did before, sets voice `statusTimeouts` to `null`, keeps every other setting, and writes it back. Run it again and it changes nothing more.

1. Print the plan without sending a request:

   ```sh
   npm run twilio:setup -- --update-webhooks <public-host> --dry-run
   ```

2. Apply it, with the host the app answers on now:

   ```sh
   make update-webhooks DOMAIN=<public-host>
   ```

   For each firm it prints a line such as `harbor-ridge: voice conversations go inactive 5 minutes and close 30 minutes after the last communication until now. From this update, voice conversations close when the call ends (VOICE statusTimeouts null).` The same run also points the signing rule, the Conversation Intelligence webhooks, each status callback, and each number's voice webhook at that host, which changes nothing when the host is the one they already use.

3. Check it:

   ```sh
   make twilio-status
   ```

   Each Conversation Configuration line should end with `voice conversations close when the call ends`.

Then place a test call to a firm's number, say something, and hang up. A conversation already open keeps the old timeouts, so wait 30 minutes after the last call before the update, or expect the first call to join the old conversation. After the call, you should see:

- An `intelligence.received` line in the Worker's log soon after you hang up, followed by `intelligence.stored`, and the summary on the Conversations page (`/console/conversations`)
- A second call from the same number recorded as a new conversation on the Conversations page

The setting was applied to the real account on December 11, 2026 ([What a person has tested](testing-status.md)). Twilio accepted `null`. On a call that day the conversation closed when the call ended, and the Conversation Intelligence summary reached the app 2 seconds after the call's receipt was written. Which credential the update used wasn't recorded, so whether the Conversation Configuration update accepts the API key is still unconfirmed.

## What setup creates

| Resource | How many | What it's for |
|---|---|---|
| API key | 1, unless you bring your own | The credentials the scripts use for every request once the key exists, and that Agent Connect uses at runtime |
| Webhook signing key (a SharedKey) | 1, shared | The secret Twilio signs this app's webhooks with, and the app checks them with |
| Webhook signing setting | 1, shared | Tells Twilio to sign with the key, using HMAC-SHA256 |
| Webhook signing rule | 1, shared | Applies the setting to every webhook URL under `https://<public-host>/` |
| Conversation Intelligence configuration | 1, shared | A summary at the end of each conversation, sent to a webhook. Real-time sentiment on every message too, only with `TWILIO_INTELLIGENCE_REALTIME_SENTIMENT=true` |
| Conversation Memory store | 1 per firm | Each firm's memory of the people it talks to, kept apart from every other firm |
| Conversation Configuration for Conversation Orchestrator | 1 per firm | Links the firm's memory store, the shared Conversation Intelligence configuration, and the firm's phone number. Voice conversations close when the call ends. |

With four firms, that's 13 resources, or 12 when you bring your own API key, or 3 fewer with `SKIP_SIGNING_KEY=1`. Twilio documents a limit of 15 Conversation Memory stores per account. Setup counts the stores `.env` records plus the ones it would create, and refuses to start if the total would pass 15. It can't see stores made outside these scripts.

Resource names come from `PROJECT_NAME` and the firm slug only:

| Resource | Name | Example |
|---|---|---|
| API key | `<project>-api-key` | `demo-api-key` |
| Webhook signing key, setting, and rule | `<project>-signing-key`, `<project>-signing`, `<project>-signing-rule` | `demo-signing-key` |
| Conversation Intelligence configuration | `<project>-intelligence` | `demo-intelligence` |
| Conversation Memory store | `<project>-<firm>-memory` | `demo-quillfen-mutual-memory` |
| Conversation Configuration | `<project>-<firm>-orch` | `demo-quillfen-mutual-orch` |

### Name length

Twilio refuses a Conversation Configuration display name longer than 32 characters with HTTP 400:

```text
Bad request: displayName: size must be between 0 and 32
```

We don't know whether the memory store, the Conversation Intelligence configuration, and the API key have the same limit, so setup holds every name to 32 characters. `PROJECT_NAME` can be up to 9 characters. With 9, the longest name is the memory store for `quillfen-mutual`, at exactly 32.

Before its first request, setup works out every name the run would create and stops if any is over 32 characters. The error names each resource and its length and tells you to shorten `PROJECT_NAME`. A resource whose id `.env` already records is skipped, whatever its name. Setup never renames one, and `make update-webhooks` does, as "Bring display names up to date" explains. It checks the names it would send against the same 32-character limit before its first request. The dry run lists each name it would create with its length.

## Why the scripts use an API key

Your account auth token can do anything in your Twilio account, and you can't limit it to some products or revoke it without affecting everything else that uses it. An API key is a separate credential. You can restrict what it can reach, give it its own name, and rotate or revoke it on its own. If an API key leaks, you revoke that key and the rest of the account keeps working.

For that reason every request these scripts make carries the API key whenever `.env` has one. The auth token is sent in a request in two cases only:

- Setup sends it once to create the API key, when `.env` has no key yet.
- Destroy sends it once to delete an API key that setup created, as described in "Delete the resources."

## Choose how to start

You can start in one of two ways. Both end with an API key in `.env`.

### Bring your own key

We recommend this one. Setup never sends the auth token, and you can leave `TWILIO_AUTH_TOKEN` empty.

1. In the Twilio Console, create an API key for this project.
2. Set `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY` (the key's SID), and `TWILIO_API_SECRET` in section 1 of `.env`.
3. Run setup as described below. `make setup-twilio`, `make twilio-status`, `make update-webhooks`, and `make destroy-twilio` all work without the auth token.

Destroy never deletes a key you brought.

### Let setup create the key

1. Set `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` in section 1 of `.env`, and leave `TWILIO_API_KEY` and `TWILIO_API_SECRET` empty.
2. Run setup. Its first step creates the API key with the auth token in one request and writes `TWILIO_API_KEY`, `TWILIO_API_SECRET`, and `TWILIO_API_KEY_CREATED_BY_SETUP=true` to `.env`.
3. Every later request in the same run, and in later runs, uses the new key.

If you set only one of `TWILIO_API_KEY` and `TWILIO_API_SECRET`, the scripts stop before any request and tell you which one is missing.

## Two credentials for two directions

Two different secrets prove two different things:

- The API key proves who we are when the scripts and the app call Twilio.
- The webhook signing key proves to the app that a webhook came from Twilio.

By default Twilio signs webhooks with the account auth token. Twilio's [webhook security page](https://www.twilio.com/docs/usage/webhooks/webhooks-security) says "By default, Twilio hashes the data with HMAC-SHA1, using your account auth token as the secret key." So without a signing key, the app needs the auth token to check webhooks, even though the scripts never send it.

With the signing key in place, the auth token isn't needed anywhere: setup and the other scripts use the API key, Agent Connect uses the API key for its requests, and the app checks webhooks with the signing key. You can leave `TWILIO_AUTH_TOKEN` empty in `.env` and in the Worker. One request isn't covered by the signing key: Twilio signs the Conversation Relay socket upgrade with the auth token. Without the auth token, the Worker admits that socket on its single-use call token alone, as [docs/voice-channel.md](voice-channel.md) explains. "What a real account has shown about the signing key" lists what's confirmed.

## The webhook signing key

Setup creates three things through Twilio's Webhooks configuration API (`https://webhooks.twilio.com/v1/Webhooks`), all with the API key, right after the API key step and before the other resources:

1. A SharedKey, with `POST /v1/Webhooks/SharedKeys`. Twilio returns its secret in this response only. Setup writes the id to `TWILIO_WEBHOOK_SIGNING_KEY_ID` and the secret to `TWILIO_WEBHOOK_SIGNING_SECRET` at once and masks the secret in every line it prints.
2. A Setting, with `POST /v1/Webhooks/Settings`, that signs with that key using `HMAC_SHA256` and adds no authentication of its own (`"auth": {"source": "INLINE", "value": {"scheme": "NONE"}}`). Its id goes to `TWILIO_WEBHOOK_SIGNING_SETTING_ID`.
3. A Rule, with `POST /v1/Webhooks/Rules`, that matches every webhook URL starting with `https://<public-host>/` (`PREFIX_MATCH`) and sends all of them to the Setting. Twilio answers `202` with an Operation, and the id goes to `TWILIO_WEBHOOK_SIGNING_RULE_ID` at once. Setup then waits for the Operation (see "Waiting for a rule change").

`TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP` lists which of the three setup created, such as `key,setting,rule`. Destroy deletes only those.

The Rule is needed because "A Setting on its own changes nothing," as Twilio's [webhook configuration page](https://www.twilio.com/docs/usage/webhooks/webhook-configuration) puts it: "Twilio applies a Setting only when a Rule points a matching webhook URL at it." Rules match by URL, so the signing key covers this app's host and nothing else in the account. We chose a prefix over the `DEFAULT` rule, which would sign every webhook the account sends, including other apps', and which the account can have only one of.

### Why HMAC-SHA256

Twilio's [shared keys page](https://www.twilio.com/docs/usage/webhooks/webhook-shared-keys) lists two algorithms, `HMAC_SHA256` ("Preferred for new integrations") and `HMAC_SHA1` ("Matches the legacy Twilio signature scheme"), and the choice is free. Setup uses `HMAC_SHA256` because Twilio recommends it and because SHA-1 is a weaker hash. A Setting's algorithm can't be changed after it's created. The app accepts either one, whichever the request names.

### When the tunnel host changes

The Rule matches the host by prefix, so it has to move with the host. `make update-webhooks DOMAIN=<host>` reads the Rule first. When its prefix is already `https://<host>/`, it says so and sends no change. Otherwise it updates the prefix (`PATCH /v1/Webhooks/Rules/{id}`) and waits for the Operation before the other webhooks. With `SKIP_SIGNING_KEY=1`, it leaves the Rule alone. Until then, webhooks sent to the new host match no Rule, and Twilio signs them with the auth token. Twilio's page says a change takes 30 to 90 seconds to propagate, and webhooks may use the earlier configuration until it has. A quick tunnel from `make tunnel` gets a new host every time it starts.

### Waiting for a rule change

On a real account, a Rule create stayed `RUNNING` for about 75 seconds before it was `COMPLETED`, and Twilio answered with `retry-after: 60`. The scripts wait for the `retry-after` time first (at most 90 seconds), then check every 5 seconds, for up to 4 minutes. While they wait they print one line saying Twilio's docs give 30 to 90 seconds for a change to take effect.

If the Operation is still running after 4 minutes:

- Setup has already recorded the Rule, so it warns that the Rule was created and may still be propagating, and carries on. A rerun skips the Rule.
- `make update-webhooks` warns that Twilio accepted the change and is still applying it, and carries on with the other webhooks, which don't depend on it.
- Destroy stops, since Twilio refuses to delete the Setting until the Rule is gone. Run it again a few minutes later.

`make twilio-status` shows the Rule's prefix. An Operation that ends `FAILED` or `CANCELLED` stops the run with exit status 1.

### Accounts without the feature

Pass `SKIP_SIGNING_KEY=1` to `make setup-twilio` (`--skip-signing-key` for the script). Setup then makes no Webhooks configuration call, Twilio keeps signing with the auth token, and the app needs `TWILIO_AUTH_TOKEN`.

### How the app checks a webhook

The SMS webhook, the voice webhooks, the Conversation Intelligence webhook, and the Twilio Conversation Relay socket upgrade all go through one check in `src/channels/webhook-signature.ts`:

1. A request with `X-Twilio-Webhooks-Signature-Settings` (`key=<sharedKeyId>,algorithm=<algorithm>`) must name the configured key and `HMAC_SHA1` or `HMAC_SHA256`, and its `X-Twilio-Signature` must match the signing secret. Anything else is refused. The auth token is never tried for it.
2. A request without that header was signed with the auth token. It's checked with `TWILIO_AUTH_TOKEN` when the Worker has one, and refused when it doesn't.
3. With `TWILIO_REQUIRE_SHARED_KEY_SIGNATURE=true`, an HTTP webhook without the header is refused even when the Worker has the auth token. The socket upgrade is the exception: Twilio never signs it with a shared key, so with no auth token it is admitted on its call token alone (docs/voice-channel.md).

Each check writes one log line, accepted or refused, such as `{"event":"webhook.signature","outcome":"accepted","route":"/twiml","secret":"shared_key","algorithm":"HMAC_SHA256","reason":"valid","url_basis":"configured_public_host","beta_settings_header":false}`. The line never holds a secret, a signature, or the key id. Each isolate also logs once what its configuration accepts, and when it accepts nothing, the line goes to the error log and says why.

What's computed, and what's an assumption:

- The string signed is the full URL followed by each form field name and value, sorted by name. A JSON webhook's URL carries `bodySHA256`, the hex SHA-256 of the body. That's what Twilio documents for the auth token. The pages don't describe it separately for a shared key or for SHA-256, so the app assumes it's the same.
- The HMAC key is the secret's UTF-8 bytes, as given, and the signature is base64. That matches Twilio's helper library for the auth token. The pages don't say how a shared key's secret is used or how the result is encoded, so this is an assumption for the shared key.
- Comparison is constant time, and the URL is tried with and without its port, the way Twilio's helper library does.

### Rotating the key

Twilio's page describes rotation as: create a new SharedKey and Setting, test, move the Rule, then delete the old Setting and the old SharedKey. These scripts don't automate it. The app accepts one shared key at a time, so a rotation means changing `TWILIO_WEBHOOK_SIGNING_KEY_ID` and `TWILIO_WEBHOOK_SIGNING_SECRET` in the Worker when the Rule moves. A webhook that names the other key is refused, so expect refusals during the 30 to 90 seconds Twilio takes to propagate the change. Accepting two keys at once isn't built.

## What setup never does

- It never buys, releases, or deletes a phone number. It only updates the webhooks and capture rules of numbers you list in `.env`.
- It never prints the auth token, the API key secret, the API key SID, the webhook signing secret, or an `Authorization` header. Output masks anything shaped like a token.
- It never sends credentials to a host outside `twilio.com`.
- It never retries a request with the auth token unless you ask it to, as described in "If Twilio rejects the API key."

## Prepare .env

1. Run `make setup-environment`. It checks for Node.js, npm, Docker, and the Supabase CLI, installs dependencies, and creates `.env` from `.env.example` if you don't have one.
2. Fill in section 1 of `.env`: your Account SID, either an API key and secret or the auth token, and a phone number for each firm that has one.
3. Run `npx tsx scripts/twilio/setup.ts --dry-run --domain <public-host>` to see the plan. It makes no API calls and changes nothing in `.env`. It shows the credential mode, which credential each planned call would use, the webhook URLs it would send, and the prefix the signing rule would cover.

Phone numbers are optional. A firm without one still gets its memory store and Conversation Configuration, but the configuration has no capture rules, so no call or message reaches that firm. Setup names every firm that has no number.

## Create the resources

```sh
make setup-twilio DOMAIN=<public-host>
```

Once `.env` records the host, `make setup-twilio` on its own uses it. Setup first prints what it needs before its first request, then the credential mode. It's one of "API key from .env", "API key created by setup", or "auth token only until the key exists." Each step then prints its number and the resource it's working on. A step whose id is already in `.env` is skipped. If a run stops partway, fix the problem it names and run the same command again. It continues from the first resource that isn't recorded.

To set up one firm, run `npm run twilio:setup -- --firm harbor-ridge`. Add `--domain <public-host>` if `.env` doesn't record the host yet.

## Check status

```sh
make twilio-status
```

This prints the credential mode, lists every resource `.env` records, and asks Twilio whether each one still exists. It only reads, and every check uses the API key. Until `.env` has an API key, it lists what's recorded and makes no calls.

For the signing key, status says whether `.env` holds the secret, never its value. For the signing rule, it reads the rule's prefix and says whether it matches `TWILIO_VOICE_PUBLIC_DOMAIN`. A mismatch means webhooks to the recorded host are signed with the auth token until you run `make update-webhooks`.

A standard API key that you create in the Twilio Console can't read its own record. That's documented: Twilio's [API keys overview](https://www.twilio.com/docs/iam/api-keys) (read December 11, 2026) gives a standard key "Access to all Twilio API resources, except for Accounts or Keys resources." Twilio answers HTTP 401 with this message:

```text
The provided key does not have the permissions to access this endpoint
```

When the key came from you and the other checks went through with it, status prints one line saying the key's record wasn't read and that the other checks passing shows the key works. It doesn't count as a failure, and it doesn't suggest the auth token. When no other check went through, status reports the 401 and exits with status 1. Status never prints the key SID.

## Update webhooks

When the app moves to a new public host name, point the webhooks at it:

```sh
make update-webhooks DOMAIN=<public-host>
```

First it moves the webhook signing rule's prefix to `https://DOMAIN/`, when `.env` records a rule. Then, for each firm, it reads its Conversation Configuration, sets the status callback to `https://DOMAIN/webhook`, sets the voice channel's `statusTimeouts` to `null` (see "Voice conversations close when the call ends"), adds the firm's number to the capture rules if it has one, and writes the whole configuration back. Every firm's status callback is the same URL, and the Worker tells firms apart by the configuration id and the number in each event. Settings it doesn't manage are kept. It also points the shared Conversation Intelligence webhooks and each number's voice webhook and call status callback (`https://DOMAIN/twilio/call-events/status`) at the new host, keeping every Conversation Intelligence rule as it is, and writes the host to `TWILIO_VOICE_PUBLIC_DOMAIN` in `.env`. It checks the host with the same rules as setup. Run it again after you add a number to `.env` to bind that number. Every call uses the API key.

### Bring display names up to date

A resource's display name comes from `PROJECT_NAME` and the firm slug when setup creates it. If either changes later, the resource keeps its old name, and the Twilio Console shows names that match nothing in the repo. `make update-webhooks` fixes that in the same run. For the shared Conversation Intelligence configuration and for each firm's Conversation Memory store and Conversation Configuration, it compares the display name and description in Twilio with what a fresh setup would send today:

| Resource | How the name changes | Twilio's page |
|---|---|---|
| Conversation Intelligence configuration | In the `PUT /v3/ControlPlane/Configurations/{id}` that moves its webhooks | [Update an Intelligence Configuration](https://www.twilio.com/docs/api/intelligence/v3/configurations/update-configuration) |
| Conversation Memory store | A separate `PATCH /v1/ControlPlane/Stores/{storeId}` with only the fields that differ, sent only when one does | [Update a Memory Store](https://www.twilio.com/docs/api/memory/v1/store/patch-store) |
| Conversation Configuration | In the `PUT /v2/ControlPlane/Configurations/{id}` that sets its status callback | [Update Configuration](https://www.twilio.com/docs/api/conversations/v2/configuration/update-configuration) |

All three pages, read December 11, 2026, list the display name and the description as fields you can update, so none of these resources has to be deleted and created again to get a new name. The memory store's update answers with an operation, and the run waits for it like a create.

For each resource the run prints one line. A name that differs reads like "harbor-ridge: Conversation Memory store <id> was named demo-old-memory until now. From this update, it is named demo-harbor-ridge-memory." A name that already matches reads "is already named demo-harbor-ridge-memory, with the description setup gives it. Unchanged." The dry run (`npm run twilio:setup -- --update-webhooks <host> --dry-run`) prints each name it would send and makes no calls, so it can't say which ones differ. `make twilio-status` can, since it reads each resource. It prints the current name and whether it matches.

If Twilio refuses a memory store's new name, for example because another store already has it, the run warns, keeps going with the webhooks, which don't depend on the name, and exits with status 1. Fix the cause or rename the store in the Twilio Console, then run the update again. When `PROJECT_NAME` isn't a name setup accepts, the run leaves every name as it is and says so. The API key and the webhook signing key, setting, and rule aren't renamed. Their names carry the project name only.

## If Twilio rejects the API key

One update is confirmed with a standard API key: moving the webhook signing Rule answered HTTP 202 on a real account on December 10, 2026. We haven't confirmed that the other endpoints these scripts call accept an API key for updates, or that any accepts one for deletes. If Twilio rejects a request made with the API key with HTTP 401 or 403, and `.env` also has the auth token, the script stops. The error names the call and explains how to opt in to a retry with the auth token.

To allow it, add `ALLOW_AUTH_TOKEN_FALLBACK=1` to the make command, or pass `--allow-auth-token-fallback` to the script:

```sh
make setup-twilio ALLOW_AUTH_TOKEN_FALLBACK=1
```

Each time a call falls back, the script prints one line that names the call. It never prints the credential. Without an auth token in `.env`, there's nothing to fall back to, and the script reports the HTTP error.

A 401 or 403 whose message says the terms of service haven't been accepted is the AI/ML Features Addendum, described in "Before you start." It never falls back, even with `ALLOW_AUTH_TOKEN_FALLBACK=1`.

## Error messages

The scripts print Twilio's own error message after the HTTP status. A message longer than 300 characters is cut at the last whole word that fits and ends with three periods. Anything shaped like a credential is masked before the cut, so no part of a secret is printed.

## Delete the resources

```sh
make destroy-twilio
make destroy-twilio YES=1
```

The first command lists what would be deleted, with the credential each delete would use, and changes nothing. The second deletes every resource `.env` records, in the reverse of the order setup made them, and clears each id from `.env` as it goes. A resource Twilio no longer has counts as deleted, so you can rerun it after a partial failure. Phone numbers are left as they are.

The webhook signing parts go after the Conversation Intelligence configuration, in the order Twilio requires: the rule (destroy waits for its Operation), then the setting, then the key. Twilio answers `409` for a setting a rule still uses, or a key a setting still uses. Destroy deletes only the parts `TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP` names, says which recorded parts it left, and clears the secret from `.env` only with the key.

Destroy handles the API key last:

- A key you brought stays in Twilio and in `.env`.
- A key setup created is deleted with the auth token, as the final request. Destroy doesn't ask a key to delete itself, since we haven't confirmed that Twilio allows it.
- A key setup created, with no auth token in `.env`, stays in place. Destroy names the key and tells you to delete it in the Twilio Console, then exits with status 1.

## Prove each firm's memory store keeps to itself

Each firm gets its own Twilio Conversation Memory store. `make prove-tenant-memory` checks, on the real service, that what one firm's store holds can't be read through another firm's store. The automated tests show this against a fake. The proof has run once on a real account, by a script, as "What the proof's run on December 11, 2026 showed" describes.

1. Run `make prove-tenant-memory`. It's a dry run. It prints every call a real run would send and sends nothing.
2. Run `make prove-tenant-memory REAL=1` to send them. It uses the first two firms with `TWILIO_MEMORY_STORE_ID_<FIRM>` set in `.env`. Add `FIRMS=harbor-ridge,corrowind` to pick two others.

A real run writes one synthetic profile and one synthetic observation in each of the two stores. Each holds its own random marker and says it's a test item that describes no real person. The run reads each item back through its own store, then tries every read the Conversation Memory API offers through the other store: the profile and its traits, identifiers, observations, observation revisions, and conversation summaries by id, a recall with the marker as the query, a lookup by the identifier, and the list of profiles. Each read prints a line. A read by id passes when Twilio answers not found, or 403, and a search passes when the other firm's item isn't in the answer.

The run deletes what it wrote, including after a failed step or Ctrl-C, and reads again until each deletion shows. It prints anything it couldn't confirm gone, with the call that removes it. It exits with 0 when the stores are isolated and the account is as it found it, 2 on a leak, and 1 otherwise. It uses the API key only, never the auth token, and prints no secret, account id, or phone number.

What to expect:

- A run costs about $0.04: 4 recalls at $0.007 each, up to 2 daily utilized profiles at $0.005 each, and about 60 profile operations, which are free up to 100,000 a month.
- Create Profile needs a trait that the store promotes to an identifier. The proof writes one that isn't a phone number, preferring email, and stops before writing anything if the store has none.
- Twilio's pages say deletions finish later and don't say how long, so cleanup waits up to 2 minutes for each.
- `scripts/twilio/memory-isolation-proof.ts` cites the Twilio pages each call follows. The multi-tenant blueprint carries the same file.

### What the proof's run on December 11, 2026 showed

At about 4:50pm Eastern on December 11, 2026, a script ran `make prove-tenant-memory REAL=1` once against a real account, between two of the four firms' stores. No person watched each call. It took 8 seconds and exited with 0:

- Both stores promote `Contact.email` to an identifier, so the proof wrote an email-shaped synthetic identifier in each.
- It wrote one synthetic profile and one synthetic observation in each store, and read each back through its own store by listing the observation and by lookup.
- All 20 reads of one firm's item through the other firm's store passed, 10 for each firm. Get Profile, List Profile Traits, List Profile Identifiers, List Observations, Retrieve Observation, List Observation Revisions, List Conversation Summaries, and the recall each answered 404. Lookup Profiles and List Profiles answered 200 without the other firm's item.
- Every delete was accepted and every item was confirmed gone, so the account was as the run found it.

The recall proves less than the other reads. For both firms, the recall through the firm's own store didn't return the marker, because the item wasn't indexed yet. The recall through the other store is still checked, but with no positive recall beside it, its 404 shows less.

The run also settled three open questions. A store that setup creates promotes an identifier other than a phone number. A store answers 404 for another store's profile id. Deletes of a profile and an observation finished within seconds. [docs/testing-status.md](testing-status.md#the-memory-isolation-proof-on-december-11-2026) has the full result.

## What a real account has confirmed

Confirmed against a real account on December 10, 2026, with an API key created in the Twilio Console:

- These calls accept the API key: the Conversation Intelligence configuration create, the Conversation Memory store create and its operation polling, and the Conversation Configuration create.
- The read-only status checks accept the API key for the Conversation Intelligence configuration, the memory stores, the Conversation Configurations, and the phone number lookup.
- The Conversation Configuration create accepts a status callback in the create body, and accepts empty capture rules for a firm with no phone number.
- A Conversation Configuration display name over 32 characters gets HTTP 400, with the message in "Name length."
- A standard API key can't read its own `Keys` record. It gets HTTP 401, with the message in "Check status." Twilio's [API keys overview](https://www.twilio.com/docs/iam/api-keys) documents this: a standard key can't access the Keys resources.
- An account that hasn't accepted the AI/ML Features Addendum gets HTTP 401 on the first create, with the terms of service message in "Before you start."
- A Conversation Intelligence webhook URL must be a public HTTPS address. A host that doesn't resolve, such as `placeholder.example.com`, gets HTTP 400.
- A standard API key creates the webhook signing key, Setting, and Rule. The AI/ML Features Addendum didn't block them. Status and a setup rerun found all three and skipped them.
- A Rule create or update answers HTTP 202 with `operation-id`, `location` (the Operation's full URL), and `retry-after: 60` headers. The body holds `operation` (with `id`, `status`, `statusUrl`, `resourceId`, `createdAt`, `completedAt`, `error`, and `retentionPeriod`) and `rule` (with `id`, `friendlyName`, `matchType`, `prefix`, `settings`, `createdAt`, `updatedAt`, and `description`). The Rule id is in `rule.id` and `operation.resourceId`.
- The Rule create's Operation stayed `RUNNING` for about 75 seconds.
- One update accepts the API key: moving the webhook signing Rule's prefix (`PATCH /v1/Webhooks/Rules/{id}`) answered HTTP 202.

Still unconfirmed:

- Whether the other update calls accept an API key: the Conversation Configuration and Conversation Intelligence webhook updates, and the phone number webhook update
- Whether the teardown's delete calls accept an API key. No teardown has run on a real account. The memory isolation proof's Delete Profile and Delete Observation calls did accept one on December 11, 2026.
- Whether the memory store, the Conversation Intelligence configuration, and the API key have the same 32-character name limit
- Whether Conversation Orchestrator checks a status callback URL the way Conversation Intelligence checks webhook URLs, and what "public HTTPS URI" requires exactly
- Whether a key that setup creates can read its own record. Twilio's API keys overview says a standard key can't access the Keys resources, so we expect it can't.
- Whether an API key can delete itself
- Whether the Conversation Configuration update that sets `"statusTimeouts": null` accepts the API key. Twilio accepted `null` on December 11, 2026, and a summary then arrived 2 seconds after a call's receipt (see "Voice conversations close when the call ends").

## What a real call confirmed

Confirmed on December 10, 2026, on real calls to one real Twilio number. Six calls were placed. The first was refused at the Twilio Conversation Relay socket before any conversation, and the other five were conversations ([docs/voice-channel.md](voice-channel.md)).

- The first conversation ran end to end, with a confirm, a handoff for a coverage question, and one priced receipt.
- The voice action callback (`/conversation-relay-callback`) arrived signed with the shared key and passed the check.
- Conversation Orchestrator sent the call's events to `POST /webhook`.
- Conversation Intelligence posted to `/intelligence-webhook` during the call.

## What a real account has shown about the signing key

Twilio's pages say the rules apply to "webhooks that Twilio sends to your URL endpoints." They don't name the products that honor them, and they don't mention WebSocket connections. A real call on December 10, 2026 showed, in the Worker's `webhook.signature` log lines:

- The voice webhook on `/twiml` arrived signed with the shared key, using `HMAC_SHA256`, and passed the check. Twilio's SHA-256 computation matches the app's for form webhooks.
- Twilio Conversation Orchestrator webhooks on `/webhook` (call events) arrived signed with the shared key and passed.
- The voice action callback on `/conversation-relay-callback` arrived signed with the shared key and passed.
- The Twilio Conversation Relay socket upgrade on `/ws` arrived with no settings header, so it was signed with the auth token. Signing rules don't apply to it. [docs/voice-channel.md](voice-channel.md) explains how the Worker admits it without an auth token, on its single-use call token.

Still unconfirmed:

- An inbound SMS through Conversation Orchestrator. The events seen were call events.
- The voice status callback (`/twilio/call-events/status`)
- Whether Conversation Intelligence signs with the shared key or the auth token. Its posts on that call never reached a signature check. A summary on December 11, 2026 passed the check and was stored, and which secret signed it wasn't recorded.
- Every detail of a supervision operator's result. The first ones arrived on December 11, 2026, each with `metadata.system.inputCharacters`, `outputCharacters`, and `resolvedModel`, and [docs/supervision.md](supervision.md) lists which assumptions they confirmed.
- The JSON webhook's computation with `HMAC_SHA256` and `bodySHA256` in detail. The Orchestrator events passed, which suggests it matches. `HMAC_SHA1` with a shared key hasn't been seen.
- How Twilio retries a webhook under this Setting. Setup leaves out the `connection` object, and the [webhook settings page](https://www.twilio.com/docs/usage/webhooks/webhook-settings) says "Twilio applies system defaults when you omit it," but also says of `retryPolicy` "No retries when omitted."
