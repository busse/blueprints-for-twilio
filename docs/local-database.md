# The local database

This page explains how the local databases work: the one you test with, the one the automated suites use, and the commands that change each. The rule behind all of it is that nothing you do day to day deletes data you made by hand, such as receipts from real calls or a phone number you set on a seeded policyholder.

## Two local stacks

| Stack | Config | Ports | Who uses it |
|---|---|---|---|
| Working | `supabase/config.toml` (project `visitline`) | 54460–54469 | You, in the browser and by phone, through `make dev` |
| Test | `supabase/test-stack/supabase/config.toml` (project `visitline-test`) | 54510–54519 | The automated stack suites only, through `npm run test:stack` |

Both build the same schema. The test stack's `migrations` folder is a link to `supabase/migrations`, and `test/local-database/test-stack.test.ts` checks that the two config files differ only in project id, ports, API schemas, and seed file.

## Day to day

After you pull changes or switch branches:

```sh
make migrate   # apply new migrations to the working database in place
make seed      # add whatever part of the seeded baseline is missing
make dev
```

Neither `make migrate` nor `make seed` deletes a row. Run the automated suites with `make test-stack` whenever you like. They use the test stack and leave the working database alone.

## Without Docker

On a Mac with Apple silicon, the working database can run without Docker:

```sh
make db-start-direct
make seed
make dev
```

Visitline uses three parts of Supabase: Postgres, PostgREST, and Supabase Auth. `make db-start-direct` runs those three as ordinary programs, behind one address on the working stack's ports. `make dev`, `make seed`, `make migrate`, and `make demo-reset` find it by themselves while it's running. Stop it with `make db-stop-direct`.

- The first start downloads the three programs, about 160 MB, and applies every migration. Unpacked, they take about 420 MB. Each download is pinned to a version and refused if its hash differs (`scripts/direct-stack/settings.ts`).
- Everything it writes is in `.direct-stack/`, which git ignores. The data stays there between starts. To start over with an empty database, stop it and delete `.direct-stack/database` and `.direct-stack/prepared`.
- It's a separate database from the Docker one. Neither sees the other's data, and only one can run at a time, since they share ports.
- It listens on this computer only. Like the Docker stack, it lets any program on your computer connect to the database, so keep real data out of it.
- The Supabase dashboard isn't part of it, and the programs' versions can differ from the ones Docker runs. The test stack and CI use Docker. Each blueprint that uses a database server has its own `make db-start-direct`, with its own ports and folder.

If it doesn't start, the logs are in `.direct-stack/logs/`.

## Run the scheduled jobs

`wrangler dev` never fires the Worker's cron, so nothing that a deployed Worker does every minute happens by itself under `make dev`. While `make dev` is running, run this in another terminal:

```sh
make run-jobs
```

It runs the sweep of stuck sends, proposal expiry and approval texts, and reminders once each, and prints each job's summary. `make dev` gives the Worker the local stack's service-role key for these jobs. It reads the key from the running stack at start, and never prints it. Reminder calls stay off unless `.env` sets `OUTBOUND_CALLS_ENABLED=true`. With `DEMO_LINE` set to `true`, `make run-jobs` also runs the hosted demo's scheduled reset, which wipes every firm's data.

## Migrations are forward-only

`make migrate` (or `npm run db:migrate`) runs `supabase migration up --local --include-all`. It applies each migration in `supabase/migrations` that the working database hasn't recorded yet, in timestamp order, and changes nothing else.

- To change the schema, add a new migration file with a later timestamp. Never edit a migration that's been merged, since databases that already applied it won't run it again.
- `--include-all` applies a migration even when its timestamp is older than the newest one the database has. That happens when branches are merged in a different order from the one their migrations were written in.
- If `make migrate` stops because the working database has a migration your branch doesn't, you last ran a branch that's ahead of yours. Merge `main` into your branch, or switch back to that branch. Don't delete the migration's row by hand.

When the working database is past saving, for example after a migration from an abandoned branch, `supabase db reset` followed by `npm run seed` rebuilds it from scratch. That deletes everything in it, including auth accounts, so it's the last resort and no script runs it for you.

## What the seed does

`make seed` (or `npm run seed`) adds the seeded baseline from `src/seed/scenario.ts` and leaves anything that exists as it is.

- Firms, auth accounts, offices, memberships, and territories are looked up by their seed key (slug, email, office name, user, territory name). A missing one is created with a stable id derived from its seed key (`src/seed/ids.ts`), so it gets the same id in every database.
- Policyholders are looked up by name and claims by claim number. A missing claim is created through the audited functions with its appointments, proposals, receipts, and handoffs. A claim that exists keeps its id and everything on it.
- Twilio conversations, Conversation Intelligence events, supervision flags, and inbound events are created only when their own key is new.
- It never deletes a row and never changes an id. Receipts, handoffs, proposals, conversation records, and Conversation Intelligence events from real conversations stay.
- It sets each agent account's password again, as the section below describes, and leaves every person's account as it is.
- It writes `.dev.vars` only when an agent credential value changed, and keeps the passkey verifier key that's already there.

The seed doesn't move a seeded record back to its starting state. A pending proposal that expired stays expired, for example. When a demonstration needs every scenario at its starting point, use the demo reset.

## Agent passwords and the public database switch

Each firm's agent account (`assistant@<firm-slug>.example`) is the identity the voice and text channels sign in as. Locally it follows the same published rule as every person's account, `seed-<firm-slug>-assistant`, since nothing outside your computer can reach the local database.

A hosted demo publishes its people's sign-ins on purpose, so its database is public. There, a published agent password would let anyone sign in to the database API as the assistant and call its functions directly, around the voice line's limits. `PUBLIC_DATABASE` switches the seed to what a public database needs:

| `PUBLIC_DATABASE` | `DEMO_LINE` | Agent passwords | Firm row cap |
|---|---|---|---|
| Unset | Unset or `false` | The published rule | Off |
| Unset | `true` | Random, new on every run | On |
| `false` | Any | The published rule | Off |
| `true`, or any other value | Any | Random, new on every run | On |

`make seed` and `make demo-reset` read both from the shell, then from `.dev.vars`. With the switch on, each run gives every agent account a new random password and writes it to `.dev.vars`, so restart `make dev` afterward to load it. The passwords are never printed. The firm row cap limits each firm to 2,000 rows in each firm-scoped table (`firm_row_cap` in the database), so nobody can fill a public database between resets. The automated suites always seed the test stack with the published rule, and `test/stack/public-database.test.ts` turns the switch on and off against it.

## Local overrides

Some settings exist only in your local database, such as the phone number you call from, set on one seeded policyholder. Put them in `.local-overrides.json`, which git ignores, so they're never in the repo or the seed plan. Start from the example:

```sh
cp .local-overrides.example.json .local-overrides.json
```

Each entry under `policyholderPhones` names a firm by slug, a seeded policyholder by full name, and the phone number in E.164 form. `make seed` and `make demo-reset` apply the file again at the end of every run, and print which entries they applied without printing any value.

## The demo reset

`make demo-reset` (or `npm run demo:reset`) puts every firm back to the seeded baseline. It runs `firm_wipe`, which deletes every firm's receipts, handoffs, proposals, conversation records, and Conversation Intelligence events, then builds the baseline again. It's the same code the Worker's reset job runs on a schedule for a hosted demo (`restoreBaseline` in `src/seed/runner.ts`).

It asks you to type `reset` before it changes anything. To skip the question, for example in a script, pass `YES=1`:

```sh
make demo-reset YES=1
```

Auth accounts and firms keep their ids, and every seeded account gets its seed password and display name back, so a password someone changed through the auth API stops working. Offices, memberships, and territories come back with their stable seed ids. Policyholders, claims, and appointments get new ids. Your local overrides are applied again at the end.

## The test stack

`npm run test:stack` (or `make test-stack`) does this every run:

1. Starts the test stack if it's down. The first start downloads nothing new if the working stack already runs, since both use the same images.
2. Resets the test database with `supabase db reset`, which applies every migration to an empty database and runs `supabase/test-stack/supabase/test-database-marker.sql`.
3. Seeds the full baseline into it, after checking the marker.
4. Runs each suite in order.

The marker is one row in `automated_tests.marker`, a schema only the test stack's API exposes. `test/stack/harness.ts`, `test/console/stack.test.ts`, and the test seed read it through the same URL and key they're about to use, and refuse to run without it. Pointed at the working database, a suite stops before it changes anything. `scripts/test-database.ts` holds the check.

Stop the test stack with `make test-db-stop` when you're done. CI starts it the same way, in a fresh runner for each run.

## One stack run at a time

Every checkout and worktree on your computer shares the one test stack, and each `npm run test:stack` resets it. A second run started while one is going would wipe the first run's data mid-suite, so the runner takes a lock before it starts or resets the stack:

- The lock is a directory named after the test stack's project id, `/tmp/visitline-test.stack-tests.lock`. Its `owner` file names the run's process, its start time, and its checkout.
- A second run waits for the first to finish, up to 30 minutes, and says which run it's waiting for. To stop at once instead, set `TEST_STACK_LOCK_WAIT=0`.
- The lock is removed when the run ends, including when a suite fails or you press Ctrl-C.
- A lock whose process is no longer running is stale. The next run removes it, takes the lock, and says so.

If a run refuses and no other run is going, remove the directory the message names (`rm -r /tmp/visitline-test.stack-tests.lock`) and run again. CI gives each run a fresh runner, so the lock never waits there.

`npm run test:any-hour` reruns the unit suites that read the clock under several time zones and clock times, so a test that passes only at some hours fails on every run.
