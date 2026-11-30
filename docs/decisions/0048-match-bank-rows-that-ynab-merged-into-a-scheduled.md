# 48. Match bank rows that YNAB merged into a scheduled transaction

- **Status:** Active
- **Date:** 2026-09-30
- **Area:** Sync and matching
- **Original title:** Match a bank row YNAB merged into a scheduled transaction (the schedule-merge tier, ±10 days) (2026-09-30)
- **Amends:** [#4](0004-match-transactions-by-import-id-then-date-and-exact.md)

**Context.** A report on one card: a monthly subscription charge was imported in one session and offered as new again by every later sync. A read-only YNAB GET showed the cause:
- YNAB had **auto-matched the import to the monthly scheduled transaction** on the 27th.
- The visible row `…_2026-09-27` is cleared, has `import_id: null`, and has `matched_transaction_id` set.
- The hidden imported row carries our import id, and the list endpoint never returns it.
- Every tier missed it: import id (none visible), cleared date+amount (±1 day, and the rows are 4 days apart), and the pending tiers (the row is cleared).
- Re-importing it only produced a `duplicate_import_id`, which the import marks `skipped`, so the row cycled forever.

**Decision.** Add a pass-2 tier (priority 5.5).
- It matches a YNAB row with `matched_transaction_id` set and no import id, at the **exact amount**, within ±`SCHEDULE_MATCH_DRIFT_DAYS` (10; YNAB matches scheduled transactions within about that range).
- It never guesses: it applies only when there is exactly one candidate and exactly one bank row that could claim it, and it is ledger-guarded (`isSettledWithOther`).
- `mapYnabTransactions` now carries `matched_transaction_id`.
- YNAB history is read from `HISTORY_LOOKBACK_DAYS` (= 10) before the window, so a merged row just before the window is visible.

**Why not ignore it instead.** It is in YNAB, correctly categorised. Recognising it is the honest answer. Ignoring it would hide a matcher gap that would recur for every scheduled subscription.
