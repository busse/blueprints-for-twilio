# Workshop guide

This guide takes you from a fresh clone to a working conversation with the blueprint in about 55 minutes. Each step has a time estimate. For the architecture and the full list of targets, see the [README](../README.md).

<!-- Fill in: adjust each step and its time estimate for this blueprint. Keep the total under 60 minutes, and time the path on a clean machine before you publish. -->

## What you'll build

<!-- Fill in: describe the working result in two sentences. -->

You'll run the blueprint on your own machine, connect it to a Twilio phone number through a tunnel, and talk to the agent by phone.

## 1. Check the prerequisites (10 minutes)

You need:

- A Twilio account with a voice-capable phone number
- Node.js 24 or later, which includes npm
- Make (on macOS, it comes with the Xcode Command Line Tools: `xcode-select --install`)
- ngrok, signed in with `ngrok config add-authtoken <your-token>`
- The public host name of your ngrok tunnel

Twilio rejects webhook URLs that aren't public HTTPS addresses, so setup needs a real host before it sends any request. To find yours, run `ngrok http 3000`, copy the host name from the "Forwarding" line without `https://`, and stop ngrok with Ctrl+C. `make run-local` points the webhooks at the tunnel's host again each time it starts.

## 2. Clone and install (5 minutes)

```sh
git clone <your fork's URL>
cd <your fork>
make setup-environment
```

`make setup-environment` checks Node.js and npm, installs the dependencies from the lockfile, and creates `.env` from `.env.example`. It also tells you if ngrok is missing.

## 3. Fill in section 1 of .env (5 minutes)

Open `.env` and fill in section 1 only. The setup targets write the values marked `[auto]`.

| Variable | Where to find it |
|---|---|
| `TWILIO_ACCOUNT_SID` | Twilio Console, Account Info. It starts with `AC`. |
| `TWILIO_AUTH_TOKEN` | Twilio Console, Account Info |
| `TWILIO_PHONE_NUMBER` | Twilio Console, Phone Numbers, in E.164 format |
| `PROJECT_NAME` | Any name of up to 19 letters, numbers, and hyphens. Setup adds a suffix such as `-intelligence` to it, and Twilio allows 32 characters in a name. |

Leave `TAC_ANALYTICS_DISABLED=true` as it is. It turns off the Agent Connect SDK's usage telemetry.

## 4. Accept the AI/ML addendum (5 minutes)

Twilio's Predictive and Generative AI/ML Features Addendum covers Twilio Conversation Intelligence, Twilio Conversation Memory, Enterprise Knowledge, Twilio Conversation Orchestrator, and Twilio Conversation Relay. Until your account accepts it, the first create call in setup fails with HTTP 401.

1. Open the Twilio Console.
2. Go to Orchestration, then Conversation Intelligence, then Intelligence configurations. The Console shows an "AI/ML Features" page.
3. Select the checkbox, then select **Save**.
4. Wait a few moments. The services can take a little while to become available.

To opt out later, you contact Twilio support.

## 5. Create the Twilio resources (5 minutes)

Preview the plan first. It sends no request, and it shows the webhook URLs setup would send. Replace `<your-ngrok-host>` with the host name from step 1.

```sh
make setup-twilio DOMAIN=<your-ngrok-host> DRY_RUN=1
```

Then create the resources:

```sh
make setup-twilio DOMAIN=<your-ngrok-host>
make status
```

Setup saves the host to `.env`, so later runs can leave out `DOMAIN`. It creates an API key, a webhook signing key, a Conversation Memory store, a Conversation Intelligence configuration, and a Conversation Orchestrator configuration. The signing key is three resources (a key, a setting, and a rule for your host), and it lets the server check that each webhook came from Twilio without the auth token. `make status` should show an id for each one, and "set" for the signing secret. If setup stops partway, run it again. It skips what already exists. If setup says the account can't create the signing key, run it again with `SKIP_SIGNING_KEY=1`.

The Conversation Intelligence configuration gets only the rules that run when a conversation ends. A rule that runs on every message (a `COMMUNICATION` trigger) runs its language operators on each message, and Twilio bills each run by the character. On a real account on December 10, 2026, with a real-time sentiment rule on, the usage records at about 9:45pm showed $2.92 for the day, of which Conversation Intelligence was $2.36 (81%). Setup includes such rules only when `.env` sets `TWILIO_INTELLIGENCE_REALTIME_SENTIMENT=true`, and it prints a warning when it does.

## 6. Run the blueprint locally (10 minutes)

```sh
make run-local
```

`make run-local` starts an ngrok tunnel, points the phone number and the Conversation Orchestrator and Conversation Intelligence webhooks at it, and starts the server. Leave it running.

<!-- Fill in: say what the developer should see in the terminal when the server is ready. -->

## 7. Try a conversation (10 minutes)

<!-- Fill in: give the demo flow, and say what the caller should hear at each step. -->

Call the Twilio phone number and follow the suggested demo flow in the README. The agent's first message should name you and the company.

## 8. Clean up (5 minutes)

Stop `make run-local` with Ctrl+C, then delete the Twilio resources:

```sh
make destroy
```

It lists what it will delete and asks before it deletes anything. Afterward, section 2 of `.env` is empty again.

## Troubleshooting

<!-- Fill in: add each problem a tester hit, with its fix. -->

| Problem | Fix |
|---|---|
| `make setup-twilio` says a variable in section 1 is empty or does not look right | Fill in that variable in `.env`, then run the target again. No request was sent. |
| `make setup-twilio` fails partway | Read the error, fix the cause, and run it again. It resumes after the last resource it saved. |
| `make setup-twilio` fails with HTTP 401 and says the account has not accepted the Predictive and Generative AI/ML Features Addendum. Twilio's own text is `Terms of service have not been accepted. Please accept the required terms of service before using this endpoint.` | Accept the addendum as in step 4, wait a few moments, then run the same command again. It continues from the step that stopped. Changing credentials doesn't help. |
| A create fails with HTTP 400 and `Bad request: displayName: size must be between 0 and 32`, or setup says a resource name is over 32 characters | Twilio allows 32 characters in a display name. Shorten `PROJECT_NAME` in `.env` to 19 characters or fewer, then run the same command again. Setup checks every name before its first request, and it skips resources it already saved, whatever their names. |
| `make setup-twilio` says no public host name is set, or that the domain is reserved, local, or an IP address | Run it with `DOMAIN=<your-ngrok-host>`, as in step 5. |
| A create or update fails with HTTP 400 and `Action url validation failed: url 'https://placeholder.example.com/ci-webhook' must be a public HTTPS URI` | Twilio sends webhooks only to public HTTPS addresses. Run `make setup-twilio DOMAIN=<your-ngrok-host>` with the host from step 1, or check that `TWILIO_VOICE_PUBLIC_DOMAIN` in `.env` is that host. |
| `make run-local` or `make setup-twilio` waits on the webhook signing rule | Twilio takes about a minute to apply a rule change (75 seconds on a real account), and the scripts wait up to 4 minutes. If it's still running after that, `make run-local` warns and carries on with the other webhooks. Check the rule in the Twilio Console a few minutes later. |
| Twilio's usage records show Conversation Intelligence language operators as most of the cost of a call | A rule runs on every message. Leave `TWILIO_INTELLIGENCE_REALTIME_SENTIMENT` empty in `.env`, then delete that rule from the Conversation Intelligence configuration in the Twilio Console, or run `make destroy` and `make setup-twilio` again. `make run-local` keeps every rule the configuration has, so it doesn't remove the rule for you. |
| `make run-local` says no ngrok tunnel was found | Sign in to ngrok with `ngrok config add-authtoken <your-token>`, then try again. |
| `make run-local` says package.json has no start script | The template has no server yet. Add a `start` script that runs the server on `PORT`. |
| The call connects but nothing answers | Run `make status` and check that `TWILIO_VOICE_PUBLIC_DOMAIN` matches the tunnel's host name. |
| A target says it does not run in CI | Targets that change a Twilio account refuse to run when `CI` is set. Run them on your own machine. |
