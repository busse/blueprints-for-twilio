# Workshop guide

This guide takes you from a fresh clone to a text message and a phone call answered by Twilio Agent Connect on Cloudflare Workers, in about an hour. Each step has a time estimate. The times are estimates. Nobody has run this guide from start to finish on a real account yet. For the architecture and the full list of targets, see the [README](../README.md).

This project is independent and is not affiliated with or endorsed by Twilio.

## What you'll build

You'll run the Worker on your own machine with `wrangler dev`, give it a public host with a Cloudflare quick tunnel, and connect a Twilio phone number to it. Then you'll call the number, and text it if it's registered for messaging, and the Bramblewick Bike Repair assistant answers both.

## 1. Check the prerequisites (8 minutes)

You need:

- A Twilio account with a phone number that can take voice calls and SMS
- For texts to US phones, a number registered for A2P (application-to-person) 10DLC messaging or a verified toll-free number. Calls work without it.
- Node.js 24 or later, which includes npm
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).
- cloudflared, from [Cloudflare's downloads page](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/). A quick tunnel needs no Cloudflare account.

You don't need a model key. The assistant's rule-based stand-in is the default.

Twilio's [trial account page](https://www.twilio.com/docs/usage/tutorials/how-to-use-your-free-trial-account) (read December 11, 2026) says 10DLC numbers must be registered, and toll-free numbers verified, before they can text US recipients. A2P 10DLC registration needs a paid account and can take days, so start with the call in step 8. The same page says a trial account can call or text only verified numbers.

## 2. Clone and install (5 minutes)

```sh
git clone <your fork's URL>
cd <your fork>
make setup-environment
```

Until the blueprint has its own repository, clone [busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio) and change to its `blueprints/agent-connect-on-workers/` directory in place of the fork's root. `make setup-environment` checks Node.js and npm, installs the dependencies from the lockfile, and creates `.env` from `.env.example`. It also tells you if cloudflared is missing.

## 3. Set section 1 of .env (5 minutes)

Open `.env` and set section 1 only. The setup targets write the values marked `[auto]`.

| Variable | Where to find it |
|---|---|
| `TWILIO_ACCOUNT_SID` | Twilio Console, Account Info. It starts with `AC`. |
| `TWILIO_AUTH_TOKEN` | Twilio Console, Account Info. Setup sends it once, to create an API key. |
| `TWILIO_PHONE_NUMBER` | Twilio Console, Phone Numbers, in E.164 format |
| `PROJECT_NAME` | Any name of up to 19 letters, numbers, and hyphens, such as `bramblewick`. Setup adds a suffix such as `-intelligence` to it, and Twilio allows 32 characters in a name. |

Leave `TAC_ANALYTICS_DISABLED=true` as it is. It turns off the Agent Connect SDK's usage telemetry, and the Worker refuses to start the SDK without it.

## 4. Accept the AI/ML addendum (5 minutes)

Twilio's Predictive and Generative AI/ML Features Addendum covers Twilio Conversation Intelligence, Twilio Conversation Memory, Enterprise Knowledge, Twilio Conversation Orchestrator, and Twilio Conversation Relay. Until your account accepts it, the first create call in setup fails with HTTP 401.

1. Open the Twilio Console.
2. Go to Orchestration, then Conversation Intelligence, then Intelligence configurations. The Console shows an "AI/ML Features" page.
3. Select the checkbox, then select **Save**.
4. Wait a few moments. The services can take a little while to become available.

To opt out later, you contact Twilio support.

## 5. Start the Worker and the tunnel (5 minutes)

In one terminal:

```sh
make dev
```

Wrangler starts the Worker on port 8790 and prints `Ready on http://localhost:8790`. Leave it running.

In a second terminal:

```sh
make tunnel
```

It prints `Public host:` and a host under `trycloudflare.com`. Copy it. Leave the tunnel running too. A quick tunnel gets a new host every time it starts.

## 6. Create the Twilio resources (10 minutes)

In a third terminal, preview the plan first. It sends no request. Replace `<host>` with the host from step 5.

```sh
make setup-twilio DOMAIN=<host> DRY_RUN=1
```

Then create the resources and bind the phone number:

```sh
make setup-twilio DOMAIN=<host>
make update-webhooks
make status
```

Setup creates an API key with the auth token, then a webhook signing key (a key, a setting, and a rule for your host), a Conversation Memory store, a Conversation Intelligence configuration, and a Conversation Orchestrator configuration, all with the API key. It waits for Twilio to apply the signing rule, which took about 75 seconds when Visitline, the working demo this blueprint was cut from, ran it on a real account. `make update-webhooks` points the number's voice webhook and the other webhooks at your host. `make status` shows an id for each resource and "set" for each secret.

If setup stops partway, run it again. It skips what already exists.

## 7. Restart the Worker (2 minutes)

The Worker read `.env` when it started, before setup wrote the API key and the signing key. Stop `make dev` with Ctrl+C and run it again. The tunnel can keep running.

## 8. Call and text the number (10 minutes)

1. Call the number. The assistant introduces itself as Bramblewick Bike Repair's automated assistant.
2. Ask "Where are you?", then "Do you fix brakes?", and listen to each answer.
3. Ask "Can I leave a message?", then say a short message and your name.
4. Say "That's all, goodbye." The assistant says goodbye and the call ends.
5. If the number is registered for messaging, text "What are your hours?" to it. The reply gives the opening hours.

The `make dev` terminal prints a `webhook.signature` line for each request, with `"secret":"shared_key"` for the webhooks and `"secret":"auth_token"` for the socket upgrade, plus `voice.call_started`, `voice.socket_opened`, and `voice.call_ended` for the call.

## 9. Clean up (5 minutes)

Stop the tunnel and the Worker with Ctrl+C, then delete the Twilio resources:

```sh
make destroy
```

It lists what it will delete and asks before it deletes anything. Afterward, section 2 of `.env` is empty again. The phone number stays on your account.

## Troubleshooting

| Problem | Fix |
|---|---|
| `make setup-twilio` says a variable in section 1 is empty or does not look right | Set that variable in `.env`, then run the target again. No request was sent. |
| `make setup-twilio` fails with HTTP 401 and says the account has not accepted the Predictive and Generative AI/ML Features Addendum | Accept the addendum as in step 4, wait a few moments, then run the same command again. It continues from the step that stopped. |
| A create fails with HTTP 400 and `Bad request: displayName: size must be between 0 and 32` | Shorten `PROJECT_NAME` in `.env` to 19 characters or fewer, then run the same command again. |
| `make setup-twilio` says no public host name is set, or that the domain is reserved, local, or an IP address | Run it with `DOMAIN=<host>`, using the host `make tunnel` printed. |
| Setup or `make update-webhooks` waits on the webhook signing rule | Twilio takes about a minute to apply a rule change, and the scripts wait up to 4 minutes. If it's still running after that, check the rule in the Twilio Console a few minutes later. |
| `make tunnel` says cloudflared is not installed | Install it from Cloudflare's downloads page, then run `make tunnel` again. |
| The `make dev` log shows `"outcome":"refused"` with `"reason":"settings_header_not_accepted"` | The Worker doesn't have the signing key yet. Restart `make dev` after setup, as in step 7. |
| The call connects, then hangs up after a short apology | Check the `voice.call_refused` line in the `make dev` log. A missing API key or Conversation Orchestrator configuration id in `.env` causes it. |
| Nothing reaches the Worker after you restart the tunnel | The tunnel has a new host. `make tunnel` moves the webhooks to it once setup has run, or run `make update-webhooks DOMAIN=<new host>`. |
