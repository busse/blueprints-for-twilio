# Security

This page says how to report a security problem in this blueprint, what the blueprint protects today, and what a production deployment must add.

This project is independent and is not affiliated with or endorsed by Twilio.

## Report a problem

Don't open a public issue for a security problem. Use the repository's private vulnerability reporting (the "Report a vulnerability" button on the Security tab), with the steps to reproduce it and the commit you tested. We'll reply as soon as we can.

## What the blueprint protects

| Risk | What the blueprint does | Status |
|---|---|---|
| Forged operator results | `src/signature.ts` checks every request with the shared signing key or the auth token, in constant time, with the body's hash, before the body is parsed. | In place |
| An operator result that carries instructions | The reader keeps enums and booleans only, and drops a result with any other key or value. No operator text reaches a flag or the model. | In place |
| A flag decided by text | One fixed rule in code raises flags. No model decides what's flagged. | In place |
| A staff note that carries instructions | Notes live in `guidance_notes`, which the agent account can't read. | In place |
| Guidance with free text in it | Guidance is a kind from a fixed list with typed parameters, checked by the reader and a database CHECK, whoever writes. | In place |
| A booking that breaks guidance | The tools apply the guidance, and `appointment_reschedule` refuses a time that breaks it, whoever calls. | In place |
| One firm's guidance reaching another | Row-level security on every table, composite foreign keys on `(id, firm_id)`, and each firm's own agent session | In place |
| The agent ruling or publishing | Each function checks the caller's role in the database. The agent can record a conversation for its firm, record a flag, and book a time, and nothing else. | In place |
| Credentials or conversation text in logs | Log lines hold outcomes, firm slugs, rule names, reasons, and key paths only. | In place |
| A retried delivery raising a flag twice | A flag is unique per firm, delivery, and rule. | In place, keyed on the body's hash |

## What a production deployment must add

- Create each firm's agent and supervisor accounts with generated passwords, keep the agent's in Worker secrets, and rotate them. The seed's passwords are for the local stack only.
- Give supervisors a page with their own sign-in, ideally with a passkey, in place of the scripts.
- Keep conversation state, such as the slots offered, in storage that outlasts an isolate.
- Limit the request rate on the webhook.
- Capture a real operator result, confirm each assumption in [WRITEUP.md](WRITEUP.md), and measure the operators' judgment on real conversations before you rely on their flags.
- Set a retention policy for flags and rulings.

## Data the blueprint handles

| Data | Where it lives | Retention |
|---|---|---|
| Firms, accounts, policyholders, appointments, and contractor hours | Supabase Postgres | Until you delete them. `make db-stop` deletes the local stack's data. |
| Flags, rulings, guidance, and staff notes | Supabase Postgres | Until you delete them. Every guidance version is kept. |
| Each firm's agent session | The Worker isolate's memory | Until a minute before the access token expires |
| The last local conversation's id and outcome | `.local/last-conversation.json`, on the local path only | Until `make db-reset` or `make db-stop` |
| Transcripts and operator runs | Twilio Conversation Intelligence | Set by the Twilio account |
