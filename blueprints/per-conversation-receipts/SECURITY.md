# Security

This page says how to report a security problem in this blueprint, what the blueprint protects today, and what a production deployment must add.

This project is independent and is not affiliated with or endorsed by Twilio.

## Report a problem

Don't open a public issue for a security problem. Use the repository's private vulnerability reporting (the "Report a vulnerability" button on the Security tab), with the steps to reproduce it and the commit you tested. We'll reply as soon as we can.

## What the blueprint protects

| Risk | What the blueprint does | Status |
|---|---|---|
| A caller setting its own cost | `recordReceipt` takes usage only and prices it with the price list in code. No function takes a cost. | In place |
| A receipt changed after the fact | Triggers refuse every UPDATE and DELETE on the receipts table. | In place |
| A missing figure counted as 0 | The cost function refuses a figure that's absent, and the table's CHECKs refuse a negative one. | In place |
| Usage lost when two texts overlap | A save names the version of the figures it read, and changes nothing if another text was saved first. | In place |
| Personal data in receipts and saved figures | They hold counts, times, ids, the model's name, and the outcome. No message text and no phone number. | In place |
| Credentials | The blueprint has none. The usage report reads a file. | In place |

## What a production deployment must add

- Put the report behind the business's own sign-in, and decide who may read cost data.
- Keep the receipt store's binding out of reach of anything but the turn handler, since D1 has no row-level security.
- Add a `tenant_id` column and checks if one deployment serves several businesses.
- Fetch usage records with an API key that can read usage and nothing else, and keep the file out of version control.
- Set a retention period for receipts, and decide whether a deletion request covers them. Today the triggers refuse deletes, so a retention job needs a reviewed migration.

## Data the blueprint handles

| Data | Where it lives | Retention |
|---|---|---|
| Receipts | The local D1 database in `.wrangler/state/d1`, or a D1 database when you deploy | Until `make reset` locally. No deletion path in a deployment yet. |
| Figures of open conversations | The same D1 database | Until the conversation's receipt is written. One that never ends stays until you end it. |
| Usage records | A file you pass with `--records`, or the fake one in `fixtures/` | As long as you keep the file |
