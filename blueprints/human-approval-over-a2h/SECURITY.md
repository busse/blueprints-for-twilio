# Security

This page says how to report a security problem in this blueprint, what the blueprint protects today, and what a production deployment must add.

This project is independent and is not affiliated with or endorsed by Twilio.

## Report a problem

Don't open a public issue for a security problem. Use the repository's private vulnerability reporting (the "Report a vulnerability" button on the Security tab), with the steps to reproduce it and the commit you tested. We'll reply as soon as we can.

## What the blueprint protects

| Threat | What stops it | Status |
|---|---|---|
| A stolen session cookie used to approve | A decision needs the Worker's attestation that a passkey assertion verified. A direct database call without it is refused. | In place |
| A stolen session cookie used to add the attacker's passkey | Adding a passkey needs a password sign-in in the last 30 minutes, read from the token's `amr` claim. | In place |
| A scheduler or the assistant adding a deciding passkey | Only admins and supervisors can start or finish a registration. | In place |
| A lost phone that holds a passkey | Its owner or an admin removes the passkey, and a removed passkey never decides again. | In place |
| A passkey response from a look-alike site | The Worker checks the origin and the relying party from `APP_ORIGIN`, never from the request's host. | In place |
| A recorded assertion replayed | Each challenge is single use, and the attestation names it. A decision challenge lives 2 minutes, and a challenge to add a passkey lives 5. Two requests racing with one assertion decide once. | In place |
| A signature for one proposal or decision used on another | The challenge is derived from the proposal and the decision, and the database's challenge row names both. | In place |
| One business's passkey deciding another's proposal | Another business's proposal reads as missing, and a passkey is bound to its owner and its business. | In place |
| A copied authenticator | A signature counter that doesn't move forward is refused. Synced passkeys report 0 and aren't covered. | Partial |
| The person who filed a proposal approving it | Refused at the start of a sign-off and at the decision. | In place |
| Malformed or crafted WebAuthn data | Strict parsing refuses trailing bytes, duplicate keys, off-curve points, weak RSA keys, other attestation formats, and loose DER. | In place |
| A signed-in person calling an internal function, such as the one that sets the verifier key | Every function's grant is written out, and the database test calls each internal one as a signed-in admin. | In place |
| A leaked approval link | The link carries no token and authorizes nothing on its own. | In place |

## What a production deployment must add

- Generate the verifier key, keep it only in the Worker's secrets and the database, and plan its rotation. There's one key at a time, so a sign-off in progress during a rotation fails and has to start again.
- Refresh session tokens. The blueprint signs a person out when the hour-long token expires.
- Limit the request rate per person on sign-in and sign-off.
- Connect a channel that tells supervisors a proposal is waiting, and review what it shows on a locked screen.
- Decide whether you need attestation statements to control which authenticators may sign. The verifier accepts attestation "none" only.
- Review the verifier, or replace it with a maintained library (see WRITEUP.md).

## Data the blueprint handles

| Data | Where it lives | Retention |
|---|---|---|
| Businesses, people, customers, visits, and proposals | Supabase Postgres | Until you delete them. `make db-stop` deletes the local stack's data. |
| Passkey public keys and the assertions that signed decisions | Supabase Postgres | Until you delete them. A removed passkey's row stays, so its decisions still name it. |
| The verifier key | Supabase Postgres and the Worker's secrets | Until you rotate it |
| Session tokens | An httpOnly cookie in the supervisor's browser | One hour |
