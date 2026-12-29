# Changelog

This file lists the versions of this blueprint, newest first, and what each one asks you to do. Dates are in Coordinated Universal Time.

## 0.2.0, December 29, 2026

**What to do:** apply the new migration, `migrations/0002_open_conversations.sql`. If you copied the meter into your own project, compare your copy with `src/meter.ts` and `src/open-conversations.ts`.

- The meter's figures are saved between texts, in D1. They used to be lost when the Worker restarted.
- Two overlapping texts both count, unless one of them has already ended the conversation. Then the other is refused with an error.
- [docs/adopting.md](docs/adopting.md) says how to use the blueprint in your own project.
- The sample people have names that are easier to say aloud, so the sample's total is a little different.

## 0.1.0, December 28, 2026

The first public version.
