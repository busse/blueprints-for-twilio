# Misses

Misses, a tab of the firm console's Conversations page, shows where the automated scheduling assistant didn't understand a caller or a texter. The assistant handles a narrow set of scheduling requests on purpose, and people say things outside that set. Before this page, a person found a miss only by noticing it on a call. The page counts misses from records the app already keeps, lists the conversations behind each count, and changes nothing.

Admins and supervisors open it at `/console/conversations/misses`. Other roles don't see the tab, and the database refuses them if they open the address anyway.

## What counts as a miss

Each kind comes from a record the app keeps about a conversation. None of them stores what anyone said.

| Kind | What happened | Where it comes from |
|---|---|---|
| Handed off as unclear | The request was still unclear after a clarifying question, so the assistant handed the conversation to a person | A handoff with the reason `unclear` |
| Reply replaced | A screen stopped the model's reply, and the person got a fixed reply in its place | The receipt signal `reply_replaced` |
| Asked again | The assistant couldn't tell what the person wanted and asked a clarifying question | The receipt signal `unclear_turn` |
| Sent to the model instead of read in code | A plain yes to "does that time still work?", a choice of an offered time, or a request for open times reached the model because the code didn't read it | The receipt signal `code_reading_missed` |
| Ended with nothing done | Nothing was confirmed, moved, proposed, or handed off, and the person never said they were done | Receipts whose outcomes are all `no_action` or `abandoned`, with no `conversation_closed` signal |
| Turn time limit | A turn on a call took too long, so the call stopped waiting and handed the caller to a person | The receipt signal `turn_too_slow` |
| Call length cap | A call reached its length limit and the assistant ended it | The receipt signal `call_time_limit` |

Each of these is a place where a person's words didn't map to something the assistant does. A handoff for a person-only topic, like a coverage question, isn't a miss, since the assistant is meant to hand those off. A conversation that did nothing and ended with the fixed closing reply ("No, I'm good") isn't one either.

A text conversation counts as ended with nothing done once 24 hours pass with no new message, because until then the person may still answer. A call counts as soon as it ends.

### Why some signals needed new storage

Receipts already stored each turn's outcome, and handoffs stored their reason. Six signals were only raised as turn flags or written to the Worker's log, so the app couldn't count them later. The table `receipt_signals` now stores each one beside its receipt as a name and a count, and nothing else.

| Signal | Raised by |
|---|---|
| `reply_replaced` | The turn, when a reply screen replaced the model's reply |
| `unclear_turn` | The turn, when `isUnclearTurn` found the message unclear (`src/agent/turn.ts`) |
| `code_reading_missed` | The turn, when the model called `list_open_slots`, `reschedule_appointment` with times on offer, or `confirm_appointment` after the "does that time still work?" question, and the code had read nothing in the message |
| `conversation_closed` | The turn, when it sent the fixed closing reply |
| `turn_too_slow` | The voice channel, when a turn passed its hard limit or the model call timed out |
| `call_time_limit` | The voice channel, when a call reached its length cap |

A text message turn has one receipt, so each signal on it has a count of 1. A call has one receipt for the whole call, so its counts are summed over the call's turns. The channels write signals through `receipt_signals_record` after the receipt, and only for a receipt that has some. A failed signal write is logged with the database's error code and never fails the turn, since the receipt is already written.

## How the page reads

The page below covers one firm's last 30 days. Each kind of miss is a row, with a link to its conversations.

![The Misses page for Harbor Ridge Adjusting for November 26 to December 25, 2026, with a table of misses by kind.](images/console-misses.png)

The page calls one function, `misses_read`, on the signed-in person's session.

| Rule | Where it's enforced |
|---|---|
| Only admins and supervisors of the firm read misses | `misses_read` refuses anyone else with `42501`, and the console shows the refusal |
| A firm reads only its own rows | `misses_read` runs as the caller, so row-level security scopes every receipt, signal, handoff, claim, and policyholder it reads |
| Only admins and supervisors read signals directly | The `receipt_signals_read` policy, the same readers as Twilio Conversation Intelligence results |
| Only the agent writes signals, on its own receipt | `receipt_signals_record` needs the `receipts.create` permission and a receipt the agent recorded in the last hour. No API role writes the table directly. |
| A signal holds a name and a count | The table's CHECKs allow the six names and a count from 1 to 100 |
| The read is bounded | At most 367 days, 5,000 receipts, and 1,000 handoffs. The page says when it left some out. |

The console groups receipts into conversations with the same rule as the Conversations page (one policyholder, one channel, each receipt within 24 hours of the one before), so each miss links to the same conversation there. A handoff links to its row on the Handoffs page. The Conversations page lists the last 30 days, so a miss from an older conversation has no conversation link.

The counts by kind and by day use the firm's time zone. A signal belongs to the day of its receipt, a handoff to the day it was recorded, and a conversation that ended with nothing done to the day of its last receipt.

## What the page can't see

The app doesn't store transcripts, so the page shows that a miss happened and never the words that were missed. It can't tell which phrase confused the assistant, whether two misses came from the same kind of request, or what the person meant. To learn that today, a person reads the Twilio Conversation Intelligence summary for the conversation, if one arrived, or follows up with the policyholder.

## Planned later steps

These are planned and not built. A Conversation Intelligence operator would capture the phrase the assistant missed, in the place where Twilio already processes the conversation. The app would then propose that phrase for one of the assistant's existing intents, never a new one. Each proposal would pass the evaluation suite and need a person's approval before the assistant uses it.

## Seeded misses

`make seed` adds a few signals to each firm's seeded receipts, so the page has something to show: a text turn that asked again, a text confirmation that went to the model, a text proposal whose reply was replaced, and the first call's signals. It adds a signal only when the receipt has no row for that signal yet, and it never changes a count.

## Files

| File | Contents |
|---|---|
| `supabase/migrations/20261217100001_misses.sql` | The `receipt_signals` table, `receipt_signals_record`, and `misses_read` |
| `src/domain/misses.ts` | The signal names, the miss kinds, and how a turn's flags become signals |
| `src/console/misses/` | The page's read, view model, page, and route |
| `test/console/misses.test.ts` | The view model and the page for each role, with the accessibility lint and copy rules |
| `test/agent/misses-signals.test.ts` | Which turns raise each signal, how a call sums them, and how the channel writes them |
| `test/stack/firm-records.test.ts` | The functions and the page against the real local stack, with two firms |
