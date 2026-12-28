# Deploying the hosted demo

This page explains how to deploy the Visitline working demo so anyone can try it: the Worker and its Durable Objects on Cloudflare Workers, the database on a hosted Supabase project with seeded fictional data, and a phone line anyone can call. The demo answers calls only, and texts are off. It lists every secret and variable, the Twilio webhook update, what the demo costs, the limits on the public line, and how to take the demo down.

The hosted demo is planned and isn't running. Nothing is deployed to Cloudflare, and the deploy workflow (`.github/workflows/deploy.yml`) has never run. The deploy scripts, the limits, and the scheduled reset are tested in CI against fakes and the local Supabase stack. No hosted Supabase project, Cloudflare account, or Twilio number has run them.

## What gets deployed

| Piece | Where it runs | What deploys it |
|---|---|---|
| The Worker (`src/worker.ts`): the firm console, the `/demo` page, the Twilio webhooks, and the one-minute cron | Cloudflare Workers, on the custom domain in `DEMO_HOSTNAME` | `.github/workflows/deploy.yml`, through `scripts/deploy/deploy.ts` |
| `CallSessionObject`, one Durable Object per phone call | Cloudflare Durable Objects, SQLite storage | The same `wrangler deploy` |
| `DemoLineObject`, the one counter that enforces the daily caps | Cloudflare Durable Objects, SQLite storage | The same `wrangler deploy` |
| The schema, row-level security, and audited functions in `supabase/migrations/` | A hosted Supabase project | `supabase db push` in the workflow |
| The seeded firms, people, claims, and visits | The same Supabase project | `scripts/deploy/seed-hosted.ts`, which the deploy step runs after the Worker deploys, and the scheduled reset afterward |
| The phone number's voice webhook | Twilio | `make update-webhooks`, run once by a person |

The deployed Worker always runs as the public demo line. `scripts/deploy/plan.ts` sets `DEMO_LINE` to `true` on every deploy, so the limits below can't be left off by a missing variable.

## What it costs

Prices are list prices for the United States, read on December 11, 2026, from the pages linked below and from the price list in [receipts-and-costs.md](receipts-and-costs.md). They change, so check them before you go live.

| Item | Free | Per month | Per call |
|---|---|---|---|
| Cloudflare Workers | The Free plan allows 100,000 requests a day, includes Durable Objects with SQLite storage, and limits CPU time to 10 ms per invocation | Workers Paid is $5 a month for the account, with 10 million requests, 1 million Durable Object requests, and 400,000 GB-s of Durable Object duration included | Covered by the included amounts at the demo's caps |
| Supabase | The Free plan is $0, with a 500 MB database. Free projects are paused after a week of inactivity. | Pro is $25 a month and is never paused | $0 |
| Twilio phone number | | $1.15 a month for a local US number | |
| Receiving the call | | | $0.0085 a minute |
| Twilio Conversation Relay | | | $0.07 a minute |
| Twilio Conversation Intelligence | | | $0.027 a minute of real-time transcription, and about $0.005 per 1,000 characters for the summary at the end of each conversation |
| The model | `AGENT_MODEL` `scripted` (the default) calls no model and costs $0 | | With `anthropic`, about $0.0003 a turn at the listed price of `claude-haiku-5-5` |
| Domain and DNS | The custom domain needs its zone on Cloudflare, which is free | | |

A call costs at most about $0.44: four minutes at $0.1055 a minute, plus about $0.02 for the summary. The caller script takes about two minutes, so a typical call costs about $0.22. With the default caps of 25 calls a day, the worst day costs about $11, and a worst-case month about $330. Lower `DEMO_CALLS_PER_DAY` to lower that ceiling. At 10 calls a day, the worst day is about $4.40.

We recommend Workers Paid. Nobody has measured the CPU time of a call turn or a reset, and the Free plan's 10 ms limit per invocation is likely too low for both. The Free Supabase plan should stay awake, since the Worker's cron reads the database every minute, but Supabase's pricing page doesn't say what counts as activity.

Sources: [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [Supabase pricing](https://supabase.com/pricing), [Twilio voice pricing, US](https://www.twilio.com/en-us/voice/pricing/us), and [Twilio conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing).

## Before the first deploy

You need a Cloudflare account, a Supabase account, a Twilio account with one local US number, the GitHub CLI signed in to the repository, and a local checkout that runs `make setup-twilio` ([twilio-setup.md](twilio-setup.md)).

1. Add the domain's zone to Cloudflare if it isn't there, and create a Cloudflare API token from the "Edit Cloudflare Workers" template, limited to your account and that zone. Choose the Workers Paid plan. Cost: $0 for the token and the zone, and $5 a month for Workers Paid.
2. Create a Supabase project. From its settings, copy the project URL, the anon (publishable) key, the service role (secret) key, and the database connection string. In its authentication settings, turn off "Allow new users to sign up" and leave anonymous sign-ins off. The deploy checks both and stops if either is on. On Pro, leave the spend cap on. Cost: $0 on Free, or $25 a month on Pro.
3. Put the demo number in `.env` as `TWILIO_PHONE_NUMBER_HARBOR_RIDGE` (or the firm you choose for `DEMO_FIRM`), and run `make setup-twilio DOMAIN=<the demo host>`. Setup creates the API key, the webhook signing key, the firm's Twilio Conversation Configuration and Twilio Conversation Memory store, and the shared Conversation Intelligence configuration, and writes their ids to `.env`. Leave `TWILIO_INTELLIGENCE_REALTIME_SENTIMENT` empty. Setup also points the number at the host, which answers nothing until step 5. Cost: $1.15 a month for the number, and $0 to create the rest.
4. Set the secrets and variables below with `gh secret set` and `gh variable set`. Generate `PASSKEY_VERIFIER_KEY` with `openssl rand -hex 32`. Cost: $0.
5. Set the repository variable `DEPLOY_ENABLED` to `true`, then run the deploy workflow from the Actions tab with "reseed" on. Cost: $0.
6. If setup ran with another host, such as a tunnel, point the number at the Worker with `make update-webhooks DOMAIN=<the demo host>`. From here on, every call costs what the table above says.
7. Open `https://<the demo host>/demo`, call the number, and follow the script. Cost: about $0.22 a call.

`gh secret set NAME` asks for the value, so it never appears in your shell history. The workflow prints names, never values.

## Secrets and variables

Repository secrets, all required except the model key:

| Secret | What it is | Where it goes |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | The API token from step 1 | Wrangler, in the workflow |
| `CLOUDFLARE_ACCOUNT_ID` | Your Cloudflare account id | Wrangler, in the workflow |
| `SUPABASE_DB_URL` | The database connection string, with its password | `supabase db push` |
| `SUPABASE_SERVICE_ROLE_KEY` | The service role key | The seed, and the Worker's job plane as a Worker secret |
| `PASSKEY_VERIFIER_KEY` | 32 random bytes in hex | The database and the Worker, for passkey sign-off |
| `TWILIO_API_SECRET` | The API key's secret from `.env` | Worker secret |
| `TWILIO_WEBHOOK_SIGNING_SECRET` | The webhook signing key's secret from `.env` | Worker secret |
| `ANTHROPIC_API_KEY` | A model provider key, needed only with `AGENT_MODEL` set to `anthropic` | Worker secret |

Repository variables, all required unless marked optional:

| Variable | What it is |
|---|---|
| `DEPLOY_ENABLED` | `true` lets the deploy workflow run. Any other value skips its job. |
| `DEMO_HOSTNAME` | The demo's host, such as `visitline.chrisbusse.com`. The Worker is deployed to it as a custom domain. |
| `DEMO_FIRM` | The seeded firm the number answers for, such as `harbor-ridge` |
| `DEMO_PHONE_NUMBER` | The Twilio number in E.164 format |
| `DEMO_CONVERSATION_CONFIGURATION_ID` | The firm's Conversation Configuration id from `.env` |
| `SUPABASE_URL` | The project URL |
| `SUPABASE_ANON_KEY` | The anon key. It's public by design, since row-level security is the authorization boundary. |
| `TWILIO_ACCOUNT_SID` | The account SID |
| `TWILIO_API_KEY` | The API key SID from `.env` |
| `TWILIO_WEBHOOK_SIGNING_KEY_ID` | The webhook signing key id from `.env` |
| `AGENT_MODEL` | Optional. `scripted` (the default) or `anthropic` |
| `DEMO_LINE_CLOSED` | Optional. The kill switch, described below |
| `TWILIO_REQUIRE_SHARED_KEY_SIGNATURE` | Optional. `true` refuses webhooks signed with the auth token ([twilio-setup.md](twilio-setup.md)) |
| `VOICE_MAX_CALL_SECONDS`, `DEMO_CALLS_PER_CALLER_PER_DAY`, `DEMO_CALLS_PER_DAY`, `DEMO_RESET_INTERVAL_MINUTES` | Optional. The limits below. Unset, each takes its default in code. |

The deploy script derives the rest. It sets `APP_ORIGIN` and `TWILIO_VOICE_PUBLIC_DOMAIN` from the host, names the firm's number, configuration, and agent account with the firm's key suffix (`TWILIO_PHONE_NUMBER_HARBOR_RIDGE` and so on), and takes the agent account's email from the seed plan in `src/seed/scenario.ts`. It never sets `OUTBOUND_CALLS_ENABLED`, so the demo never places a call.

The agent account's password is the one value nobody sets. Every deploy generates a new random password, hands it to the Worker as the secret `AGENT_ACCOUNT_PASSWORD_<FIRM>`, and then sets it on the account. It's never printed, never written to the repository's secrets or variables, and never stored anywhere but the Worker's secrets and the account's password hash. The section on agent passwords below explains why.

## Deploy

Run the workflow named "deploy" from the Actions tab. It runs only in `busse/blueprints-for-twilio`, only while `DEPLOY_ENABLED` is `true`, and only when a person starts it. Its steps, in order:

1. Check every secret and variable, and read the project's auth settings with the anon key. Any missing or malformed value is named, a project that allows sign-ups or anonymous sign-ins is named, and the run stops before anything changes.
2. Run the type check and the unit tests.
3. Apply the migrations with `supabase db push`.
4. Generate a new random password for the demo firm's agent account, and deploy the Worker with `wrangler deploy`, passing the custom domain, the variables, and a secrets file only the runner can read, which is deleted afterward.
5. Set that password on the agent account. With "reseed" on, wipe the hosted data and rebuild the seed baseline in the same step.
6. Check that `/healthz` and `/demo` answer on the demo host.

Steps 4 and 5 run in one process, so the password is never handed between steps. The Worker deploys first, so a scheduled reset that runs between the two already holds the new password. If step 5 fails, calls can't sign in as the agent until the Worker's next scheduled reset sets the password it holds, and the run fails, so you see it.

Run it again to deploy a new version. Leave "reseed" off to keep the hosted data as it is. The agent's password changes on every run either way.

## Point the Twilio number at the Worker

Run this from the local checkout whose `.env` holds the Twilio ids:

```sh
make update-webhooks DOMAIN=<the demo host>
```

It points the number's voice webhook at `https://<host>/twiml`, and the signing rule and the Conversation Orchestrator and Conversation Intelligence webhooks at the same host. Every number in `.env` moves to the hosted Worker, so a local tunnel stops getting calls until you run it again with the tunnel's host.

## Limits on the public line

Each limit is a Worker variable with a safe default in `src/channels/voice/demo-line.ts`. A value that isn't a whole number takes the default, and a number outside the range is clamped, so a typo can't lift a cap.

| Variable | Default | Range | What it does |
|---|---|---|---|
| `VOICE_MAX_CALL_SECONDS` | 240 on the demo line, 600 elsewhere | 60–600 | The call's Durable Object ends the call with its time limit line |
| `DEMO_CALLS_PER_CALLER_PER_DAY` | 3 | 1–20 | Calls one number may place in 24 hours. Then the caller hears that the number has reached its limit for today. |
| `DEMO_CALLS_PER_DAY` | 25 | 1–500 | Calls the line takes in 24 hours. Then every caller hears "The demo has reached its limit for today." |
| `DEMO_RESET_INTERVAL_MINUTES` | 60 | 15–1440 | How often the data goes back to the seed baseline |
| `DEMO_LINE_CLOSED` | Open | | Empty or `false` leaves the line open. Any other value closes it. |

The Worker checks the caps in `DemoLineObject` before a call's own Durable Object is created, so a refused call builds nothing, signs in to nothing, and runs no model. If the counter is missing or doesn't answer, the call is refused.

The kill switch is checked right after the Twilio signature, on every number. A closed line says "The demo line is closed right now" and hangs up.

## Texts are off in the demo

The hosted demo is voice only. The SMS channel is built and tested automatically against fakes ([sms-channel.md](sms-channel.md)). It isn't switched on anywhere, including the demo, and no text has reached a real phone. With `DEMO_LINE` on, which every deploy sets, the Worker acknowledges any text that reaches it and drops it without reading it, routing it, or answering it. The kill switch does the same. None of the steps on this page registers the number for texting or creates a messaging service.

To run the text channel on your own number, you need carrier registration first. In the United States, that's A2P 10DLC registration for a local number, which Twilio explains in [What is A2P 10DLC?](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc). Then run your own deployment without `DEMO_LINE`.

## Who the caller is

An unknown caller on a firm's own line gets a handoff and the call ends. On the demo line, every caller is treated as the firm's demonstration persona, a seeded, fictional policyholder marked by its seed key, so anyone can try the script. The Worker replaces the caller's number with the persona's before the call's Durable Object sees the call, and drops the fields Twilio derives from the number, such as `FromCity`. The call, its conversation state, its receipt, and any handoff hold the persona's fictional number.

Each demo call starts with fresh conversation state and stores none, so one caller's conversation never reaches the next. Callers share the persona's inspection, so a time one caller moves stays moved for the next caller until the reset.

The caller's real number reaches only `DemoLineObject`, as a SHA-256 digest with a random salt kept in that object. The record is deleted a day after the call, by the next admission or by the object's alarm. The logs never hold the number. Twilio keeps its own call logs with the caller's number, as it does for every call on the account.

## The scheduled reset

With `DEMO_LINE` on, each run of the one-minute cron checks whether the last successful reset or seed, as `job_runs` records it, finished at least `DEMO_RESET_INTERVAL_MINUTES` ago. When it did, the cron runs the same reset as `POST /jobs/reset` (`src/jobs/reset.ts`), which wipes and rebuilds every firm's data and writes a `job_runs` receipt. The decision is in `src/jobs/demo-reset.ts`.

A reset waits while a demo call is running, as `DemoLineObject` counts them. It waits at most 15 minutes past its due time, then runs anyway. A call still running then keeps its connection and its next turn reads the rebuilt data. A turn that fails while the data is being rebuilt ends the call with a short apology. The reset runs after the cron's approvals and reminders jobs, so it never wipes data under a job that's writing.

## Close the line or take the demo down

To close the line within seconds, without a deploy, add the kill switch as a Worker secret, which takes effect on the next call:

```sh
npx wrangler secret put DEMO_LINE_CLOSED --name visitline
```

Enter `true` when asked. Delete it with `npx wrangler secret delete DEMO_LINE_CLOSED --name visitline` to open the line again. Secrets outlast deploys, so the line stays closed until you delete it. Delete it before you set the repository variable `DEMO_LINE_CLOSED`, since a Worker can't have a secret and a variable with the same name.

To take the demo down completely:

1. Set `DEPLOY_ENABLED` to `false`, so nobody redeploys it.
2. In the Twilio Console, remove the number's voice webhook, or release the number to stop its monthly charge.
3. Run `npx wrangler delete --name visitline`. It removes the Worker and its Durable Objects with their stored records. Check in the Cloudflare dashboard that the custom domain is gone.
4. Pause or delete the Supabase project.
5. Run `make destroy-twilio YES=1` to delete the Twilio resources setup created. It never deletes phone numbers.
6. Delete the repository secrets with `gh secret delete`.

## Threats and what each limit does

| Threat | What limits it |
|---|---|
| Toll fraud, where someone uses the line to run up charges | The demo never places a call: the deploy never sets `OUTBOUND_CALLS_ENABLED`, and no reply dials a number. Inbound cost is bounded by the call length cap and the two daily caps, so the worst day is about $11 at the defaults. Twilio's geographic permissions for outbound calls can also be turned off in the Console, since the demo needs none. |
| Model spend | The default `scripted` model calls no provider. With `anthropic`, every turn is bounded by the call length cap and the daily caps, and the conversation core's token budgets ([agent.md](agent.md)). A closed line, a refused call, and a text all end before any model, since texts are off in the demo. |
| Prompt injection by a caller | The conversation core's guardrails apply to every turn ([agent.md](agent.md)): questions about coverage are caught before any model, tools are checked in code, and the agent account's database role can't approve, change policy, or manage handoffs. On the demo line a caller can only touch the shared persona's fictional visit, and the reset undoes it. |
| Scraping the console with the seeded sign-ins | Every record is fictional and the sign-ins are published on purpose. Sign-in is rate limited per IP address in the Worker, though that limit lives in isolate memory and isn't a hard ceiling. Row-level security keeps each sign-in to its own firm, and the reset undoes every change. A Cloudflare rate limiting rule on `/login` adds a hard limit. |
| Signing in as the assistant | The agent accounts' passwords on the hosted demo are random and unpublished, as the next section describes. The published rule (`seed-<firm>-assistant`) is refused. |
| Using a staff sign-in on the database API directly | Anyone can, with the public anon key. The two tables below list what that sign-in can and can't do, and what stops each. |
| One caller using up the day | The per-number cap stops a single number. Many numbers can still use the line's daily calls, and then the demo says it has reached its limit for today. That ends the demo for the day and costs nothing more. |

## Agent passwords on the hosted demo

The seed gives people's accounts passwords from a published rule (`seed-<firm>-<user>`), which the `/demo` page lists on purpose. On a public database the agent accounts (`assistant@<firm>.example`) get random passwords instead, since anyone holding an agent's password could call the agent's functions directly, around the voice line's limits. `PUBLIC_DATABASE` is the switch, in `src/seed/public-database.ts`. Unset, it follows `DEMO_LINE`, so the hosted Worker and the deploy treat the database as public without a setting.

| Account | Its password | When it changes |
|---|---|---|
| The demo firm's agent | Random, generated by the deploy, held only in the Worker's secrets | Every deploy. Each scheduled reset sets it back to the Worker's value. |
| Every other firm's agent | Random, generated by the seed and kept nowhere | Every deploy, seed, and scheduled reset |
| People | The published rule | Never. Each reset puts it back if someone changed it. |

We considered rotating the demo firm's agent password on every scheduled reset too. The scheduled reset runs inside the Worker, and the Worker can't change its own secrets without holding a Cloudflare API token, which would be a bigger thing to leak than the password. So the scheduled reset keeps the password the Worker holds, and refuses to set one that matches the published rule, and every deploy replaces it. Run the deploy workflow to rotate it on demand.

`test/stack/public-database.test.ts` checks against the local test stack that the published agent passwords are refused with the switch on, that each run's passwords stop the last run's from working, that the Worker's reset keeps the password the Worker holds, and that a reset puts back a person's password someone changed.

## What a published staff sign-in can do on the database API

A stranger can sign in to the hosted project's API with any published staff account and the public anon key, and call it directly, outside the console and its rate limits. These are the things that sign-in can do. None of it reaches another firm or costs money, and the scheduled reset undoes all of it.

| What the sign-in can do | What stops it or undoes it |
|---|---|
| Read every row its role reads in its own firm | Row-level security, the same rules the console uses. Every record is fictional. |
| Call the audited functions its role holds, such as rescheduling a visit, deciding a proposal, changing the firm's policy, or, as an admin, renaming offices and changing people's roles | Each function checks the role in `role_permissions` and writes the audit log. An admin can't change the agent's membership or remove the last admin. The reset wipes the firm's data and rebuilds memberships from the seed plan. |
| Create rows until the database fills up | The firm row cap. While the database is public, each firm holds at most 2,000 rows in each firm-scoped table, and the database refuses the next insert (`54000`). The reset frees it. |
| Change its own password or display name through the auth API, which locks the next visitor out | The reset sets every seeded account's password and display name back. |
| Sign out every session of its account | Nothing stops it. The next visitor signs in again. |
| Add a passkey to an admin or supervisor account | The reset deletes every passkey (`firm_wipe`). |

These are the things it can't do, and what stops each.

| What the sign-in can't do | What stops it |
|---|---|
| Read or change another firm's data | Every read policy needs a membership in the row's firm, and every audited function checks the caller's firm. The isolation suite proves it for every role in every firm. |
| Write a table directly | No API role holds insert, update, or delete on any table. Every write goes through an audited function. |
| Call the service role's functions, such as `firm_wipe` or `receipt_write` | They're granted to the service role only, so every other caller gets a permission error. |
| Spend money | The deploy never sets `OUTBOUND_CALLS_ENABLED`, so turning on reminders places no call. No text sender is wired, and texts are off on the demo line. Only the agent role records receipts, and the model runs only on a call to the demo line, under its caps. |
| Sign in as the assistant, or make a new account | The agent passwords are random. Sign-ups and anonymous sign-ins are off, and the deploy checks both. |
| Take over an account's email | With Supabase's secure email change on, a change needs a link from both the old and the new address, and every seeded address uses `.example`, which can't receive mail. Check that it's on in the project's email settings. |

We haven't tried any of this on a hosted Supabase project. The local test stack runs the same migrations, and its suites prove the database rules above. The auth settings that differ between a hosted project and the local stack (sign-ups, anonymous sign-ins, secure email change, and multi-factor enrollment) are the hosted project's own. The deploy checks the first two. A hosted project may allow multi-factor enrollment. The app never asks for a second factor, so a factor someone adds to a published account shouldn't block the next sign-in, but we haven't checked that, and the reset doesn't remove one. To rule it out, turn off TOTP enrollment in the project's authentication settings.
