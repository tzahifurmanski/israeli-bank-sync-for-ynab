# 65. Allow a 12-month lookback, pausing between an account's fetch windows

- **Status:** Amended by [#99](0099-accounts-on-one-bank-login-share-its-sign-in.md), [#102](0102-sync-every-bank-at-once-one-lane-per-bank.md)
- **Date:** 2026-09-28
- **Area:** Worker and jobs
- **Amends:** [#35](0035-run-one-sync-job-at-a-time-a-second-start-attaches.md)
- **Since then:** The pause now comes only before a sign-in that happens. A later account on a login reuses the first account's windows and pauses for none of them ([#99](0099-accounts-on-one-bank-login-share-its-sign-in.md)). The pause is now per bank, with Isracard and Amex one bank, and each bank pauses in its own lane while the others sync ([#102](0102-sync-every-bank-at-once-one-lane-per-bank.md)).
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 119 and not written down at the time. This record is assembled from the sources listed at the end.

**Context.** The months dropdown stopped at 6. A lookback longer than a provider accepts was already cut into windows by the worker, so nothing in the pipeline needed 6 as the limit.

**Decision.**
- The range is 1 to 12 months. `web/src/lib/sync-months.ts` is the single source for the dropdown, the route's validation, and the bound on `SYNC_DEFAULT_MONTHS`.
- The worker pauses between one account's fetch windows, using the same `SYNC_STAGGER_MS` wait it uses between two accounts of one provider. It never pauses before the first window. A cancel during the pause ends the account.

**Alternatives considered.** None recorded for the range. The pause came out of the security review of the change: windows were being fetched back to back, so 12 months of one card provider "would have been 4 logins in a row against an IP-level, days-long block".

**Consequences.**
- 12 months means two visible Hapoalim logins, or four Isracard requests.
- The pause applies to every provider, so a long lookback is slower everywhere.
- Not measured: how far back each provider serves data. A bank that returns nothing older simply yields an empty early window.
- This replaces "1 to 6" in [#35](0035-run-one-sync-job-at-a-time-a-second-start-attaches.md).

**Sources.** `docs/STATUS.md`, entry "Months-to-sync dropdown goes up to 12 months" (2026-09-28); `web/src/lib/sync-months.ts`; `src/sync/sync-cli-core.ts`; commit `872c017`.
