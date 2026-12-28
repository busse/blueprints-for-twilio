# Security

This page says how to report a security problem in this blueprint, what the blueprint protects today, and what a production deployment must add.

This project is independent and is not affiliated with or endorsed by Twilio.

## Report a problem

Don't open a public issue for a security problem. Use the repository's private vulnerability reporting (the "Report a vulnerability" button on the Security tab), with the steps to reproduce it and the commit you tested. We'll reply as soon as we can.

## What the blueprint protects

| Risk | What the blueprint does | Status |
|---|---|---|
| Credentials committed to Git | `.env` is in `.gitignore`, and `.env.example` holds empty values only. | In place |
| Credentials printed to a terminal or a CI log | The scripts mask the auth token, the API secret, the signing secret, the model key, and anything that looks like a key or token in every line they print. The Worker's log lines hold no secret, signature, key id, phone number, or message text. | In place |
| The auth token used where an API key would do | Setup sends the auth token once, to create the API key, and destroy sends it once, to delete that key. Every other request carries the API key. | In place |
| Forged webhook requests | `src/signature.ts` checks `X-Twilio-Signature` on every request the Worker answers, with the signing key when the request carries `X-Twilio-Webhooks-Signature-Settings` and with the auth token otherwise, in constant time. A JSON webhook's body is checked against `bodySHA256`. | In place |
| A forged or hijacked Twilio Conversation Relay socket | On the one real call observed, on December 10, 2026, Twilio signed the socket upgrade with the auth token and not the signing key. Each socket must carry the single-use token from its call's TwiML: 32 random bytes, kept as a digest, good for 60 seconds, and locked after 5 wrong tries. With the auth token configured, the upgrade's signature is checked too. | In place |
| A request routed to the wrong call | Every voice request goes to the Durable Object named by its signed `CallSid`, and the object refuses a socket or a `setup` message for any other call. | In place |
| A replayed text message | The Worker skips an SMS event id it already answered, in the same isolate only. | Partial |
| Usage telemetry from the SDK | `.env.example` and `wrangler.toml` set `TAC_ANALYTICS_DISABLED=true`, and the Worker refuses to start the SDK without it. | In place |

## What a production deployment must add

- Keep the Twilio and model credentials in Worker secrets, and rotate the auth token, the API key, and the signing key.
- Record processed SMS events in shared storage, such as a database row claimed before the turn runs, so a retry on another isolate isn't answered twice.
- Limit the request rate on every route, with Cloudflare's rate limiting rules.
- Keep conversation content out of logs, as the blueprint does, and set a retention period for the logs you keep.
- Review what Twilio Conversation Memory and Twilio Conversation Intelligence store about each caller, and set a retention policy.
- Guard the model's prompt against injection, and test it with hostile input, before you use a real model.
- Run dependency and static analysis scans in CI, and fix what they find.

## Data the blueprint handles

| Data | Where it lives | Retention |
|---|---|---|
| Twilio credentials and resource ids | `.env` on your machine, and Worker secrets if you deploy | Until `make destroy` clears the ids, and until you delete the secrets |
| The turns of a call | The call's Durable Object, in memory | Until the call ends |
| SMS event ids already answered | The Worker isolate's memory, at most 1,000 | Until the isolate restarts |
| Conversation history and the caller's profile | Twilio Conversation Orchestrator and Twilio Conversation Memory | Until the resources are deleted, under the Twilio account's settings |
| The end-of-conversation summary | Twilio Conversation Intelligence | Set by the Twilio account |
