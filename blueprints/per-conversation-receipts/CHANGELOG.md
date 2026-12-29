# Changelog

This file lists the versions of this blueprint, newest first, and what each one asks you to do. Dates are in Coordinated Universal Time.

## 0.3.0, December 29, 2026

**What to do:**

1. If your code reads the result of `costReport`, use the new names in `CostReport`:

   | Before | Now |
   |---|---|
   | `savedAppointments` | `successes` |
   | `costOfSavingConversationsMicroUsd` | `costOfSuccessfulConversationsMicroUsd` |
   | `costPerSavedAppointmentMicroUsd` | `costPerSuccessMicroUsd` |
   | `fullyLoadedCostPerSavedAppointmentMicroUsd` | `fullyLoadedCostPerSuccessMicroUsd` |

2. If you update a copy of `src/meter.ts`, copy `src/outcomes.ts` too, and put your own outcomes in it. `OUTCOMES`, `Outcome`, and `savesAppointment` moved there, and `savesAppointment` is now `isSuccess`. The old names can still be imported from `src/meter.ts`.

There's no new migration and no new setting. Receipts and saved figures from 0.2.0 work as they are, and no figure changes unless you use the new option.

- The outcomes, and which ones count as a success, are in a file of their own. A new test fails when that file and the receipts table don't list the same outcomes.
- A project that doesn't use Twilio Conversation Orchestrator can pass `usesConversationOrchestrator: false` to `meterText`, `createMeter`, `firstFigures`, or `restoreMeter`. A new conversation's characters then stay at 0. A conversation that's already open keeps the characters counted before, and a figure saved as unknown stays unknown. They were always counted before, so you had to take them out by hand.
- The error for a success with no `appointmentId` no longer speaks of appointments only.
- The claim test checks re-pricing and that a receipt can't change in two separate tests.
- The claim test's check of a negative figure now names the figure in the error it expects. In a copy with other outcomes, it could pass because the outcome was refused.
- `test/units.test.ts` imports only from `src/`, so you can copy it whole. The usage report and local conversation tests moved to `test/demonstration.test.ts`.

## 0.2.0, December 29, 2026

**What to do:**

1. Apply `migrations/0002_open_conversations.sql` and `migrations/0003_unknown_figures.sql`, in that order. The second one builds the receipts table again and keeps your receipts, so back up your database first. If you changed the outcomes or a column in `0001_receipts.sql`, make the same change in `0003_unknown_figures.sql` before you run it.
2. If you copied the meter, compare your copy with `src/meter.ts`, `src/receipts.ts`, and `src/open-conversations.ts`.
3. Allow for unknown figures. In `ConversationUsage`, `inputTokens`, `outputTokens`, and `outboundSegments` can now be `null`.

- The meter's figures are saved between texts, in D1. They used to be lost when the Worker restarted.
- Two overlapping texts both count, unless one of them has already ended the conversation. Then the other is refused with an error.
- [docs/adopting.md](docs/adopting.md) says how to use the blueprint in your own project.
- The sample people have names that are easier to say aloud, so the sample's total is a little different.

## 0.1.0, December 28, 2026

The first public version.
