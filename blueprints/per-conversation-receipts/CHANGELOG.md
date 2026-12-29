# Changelog

This file lists the versions of this blueprint, newest first, and what each one asks you to do. Dates are in Coordinated Universal Time.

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
