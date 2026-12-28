-- An abandoned call as a receipt outcome.
--
-- The voice channel closes a call as abandoned when the call ends before
-- the assistant ended it and nothing the assistant did changed anything:
-- the caller hung up with a turn still running, the call failed or was
-- canceled, or the call's object restarted and the call never came back.
-- Until now the channel only logged that, and the receipt said no_action.
--
-- This is additive. receipt_outcome keeps every value it had (confirmed,
-- rescheduled, proposal_created, handed_to_person, no_action) in the same
-- order, and abandoned is added after them. Existing receipts don't change.
-- The TypeScript twin is RECEIPT_OUTCOMES in src/domain/outcomes.ts.
--
-- receipt_saves_inspection needs no change: its CASE answers false for
-- every outcome it doesn't name, so an abandoned receipt never saves an
-- inspection. cost_report groups by every value of the enum, so it reports
-- abandoned receipts on their own row.

alter type public.receipt_outcome add value if not exists 'abandoned' after 'no_action';
