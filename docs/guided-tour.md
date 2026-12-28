# A guided tour of Visitline

This tour walks through Visitline, the working demo, in five steps. You follow one customer's request from the moment it's made to the decision, its cost, a correction to the assistant, and a second business that sees none of it. It runs on your own machine with the seeded data, and it needs no phone and no Twilio account.

All data is synthetic. Every firm, person, claim, and phone number is fictional.

## Before you start

1. Follow "Set up" in the [README](../README.md) to start the local database, seed it, and start the Worker with `make dev`.
2. Open http://localhost:8787 in a browser that can save a passkey, on a computer with a fingerprint reader, a face reader, or a PIN.
3. To start from fresh data at any time, run `make demo-reset`. It wipes every firm's data in your local database and rebuilds it, so it asks first. Do this if you seeded the data more than a day ago, because the requests in step 1 and step 2 have deadlines within about a day.

You sign in as two people. Every password follows `seed-<firm-slug>-<user-key>`.

| Step | Account | Password | Who |
|---|---|---|---|
| 1 to 4 | `milo@harbor-ridge.example` | `seed-harbor-ridge-milo` | Milo Fairweather, a supervisor at Harbor Ridge Adjusting |
| 5 | `theo@blue-heron.example` | `seed-blue-heron-theo` | A supervisor at Blue Heron Claims |

The menu has eight pages, and the line under each name says what the page shows. Five of them each show one blueprint. The sixth blueprint, multi-tenant Agent Connect, is the box above the menu that names the firm you're in.

## 1. A customer asks for Saturday

A policyholder, Thaddeus Wolcombe, wrote that weekdays no longer work and asked for Saturday morning. Harbor Ridge needs a supervisor's approval for a weekend visit, so the assistant filed a request and left the visit where it was.

Sign in as Milo. On **Today**, find claim HR2612005 under **Needs a person**, and select **Review proposal**.

You see the current time, the time requested, the rule that sent it to a person, the policyholder's own words, the deadline, and what happens if nobody decides. The sample requests get longer deadlines than the firm's own setting on **Policies**, so they're still waiting when you arrive.

## 2. A supervisor approves it with a passkey

1. Select **Passkeys and texts** on the same page, then **Add a passkey**, then **Create passkey**. Your browser asks for your fingerprint, face, or PIN.
2. Open **Approvals** and select the Saturday request again.
3. Select **Approve proposal**, then **Approve proposal with passkey**.

You see "Proposal approved and the change applied." The database checked the passkey's signature before it moved the visit. Open **History** and select the request to see who decided, which passkey signed, and the visit's new time. **Today** lists only today's visits and the next working day's, so a Saturday visit isn't on it.

This is the [human approval blueprint](../blueprints/human-approval-over-a2h/README.md).

## 3. The ledger shows what it cost

Open **Ledger**. You see what the firm's conversations cost at list prices, in total, by outcome, and per saved inspection. Every amount is an estimate, and **Read the method and the price list** says where each price comes from.

Then open **Conversations** to see the same costs one conversation at a time, with the turns and tools each one used. The **Misses** tab counts where the assistant didn't understand someone.

These are the [per-conversation receipts](../blueprints/per-conversation-receipts/README.md) and [Agent Connect on Workers](../blueprints/agent-connect-on-workers/README.md) blueprints.

## 4. A reviewer flags a mistake, and the assistant's rules change

The assistant moved another visit, for claim HR2612004, without checking that the roofing contractor could attend. A fixed rule in the app raised a flag about it.

1. Open **Supervision** and select the flag.
2. Under **Ruling**, choose **A problem**.
3. Under **Guidance kind**, choose **Check the contractor's availability before rebooking**.
4. Select **Record ruling**, then open **Supervision** and its **Guidance** tab.

You see the new rule as active, with your name and the flag it came from. From its next turn, the assistant offers and books only times when the contractor is available, and the database refuses it any other time. **Withdraw guidance** takes the rule away again.

This is the [supervision loop blueprint](../blueprints/supervision-loop/README.md).

## 5. A second firm sees none of it

Select **Sign out**, and sign in as Theo at Blue Heron Claims.

You see the same eight pages with a different firm's name, people, claims, and time zone. None of Harbor Ridge's requests, costs, or conversations are here, and **Supervision**, **Guidance** shows no rule from step 4. The database decides which rows each person can read, so a page that asked for too much would still get only its own firm's.

This is the [multi-tenant blueprint](../blueprints/multi-tenant-agent-connect/README.md).

## With a phone

Step 1 can be a real call. Connect a Twilio account and one firm's number as [docs/twilio-setup.md](twilio-setup.md) describes, put your own number on that firm's demonstration customer ([docs/local-database.md](local-database.md)), and call. Say "Can I move it to Saturday morning?", then continue from step 2 with the request you made. [docs/call-script.md](call-script.md) has the whole script.

The sixth page, **Reminders**, shows calls the assistant would place itself, and who agreed to them. It places none unless you turn calls on ([docs/reminders.md](reminders.md)). It's the [outbound reminders blueprint](../blueprints/outbound-reminders/README.md).

## How the tour was checked

An automated browser walked all five steps on December 25, 2026, against a local copy of the app from fresh data, with a software passkey. An automated agent that hadn't seen the project then followed this page as written, and what it found is fixed. No person has followed the tour yet. [docs/testing-status.md](testing-status.md) lists what a person has tested.

## What isn't built

This is the one list of what a visitor might expect and won't find.

| Feature | What happens instead |
|---|---|
| A text to the adjuster and the contractor when a visit moves | Staff see the change on **Today** when the visit is today or the next working day, and on the settled request in **Approvals**. |
| A message to the policyholder when a supervisor decides | The policyholder hears the outcome the next time they get in touch. |
| Joining the policyholder's own text thread from a handoff | A person claims the handoff and calls the policyholder back. |
| A supervision flag raised by a refused message | Flags come only from Twilio Conversation Intelligence operator results and from staff with **Raise a flag about this conversation** on **Conversations**. |
| Stored transcripts, and a view of what Conversation Memory holds | The app doesn't store what was said. **Conversations** shows records about each conversation. |
| Policy drafts, versions, and suggestions from past rulings | A saved setting takes effect from the assistant's next turn, and the audit trail records the change. |
| A button to cancel a visit | A visit is cancelled when a supervisor approves a request to cancel it. |
| Pages to set up offices, territories, and people | The seed creates them, and audited database functions change them. |
| Renaming a passkey | Removing one is built, and a demo reset removes every passkey. |
| A duty schedule for approval texts | "On duty" means a supervisor or admin who turned approval texts on. |

[docs/approvals.md](approvals.md#what-isnt-built) lists the technical limits of the approval flow.
