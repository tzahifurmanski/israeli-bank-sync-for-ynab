# 1088. Keep succeeded windows on partial sync and retry missing ones

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Sync and matching
- **Amends:** [#104](0104-a-pending-charge-s-reconciliation-releases-its-row-once-the-charge-posts.md)

**Context.** A lookback longer than a provider's per-request limit is split into several windows, each its own bank sign-in (`splitDateRange`, [#82](0082-anchor-every-fetch-window-to-the-lookback-start-not-the-previous-window.md)). Previously, if one window failed, `runAccountSync` threw and discarded the rows from every window that had already succeeded. A new user's first sync is often a long lookback, so a single timeout or transient error hid all their fetched transactions.

**Decision.**
1. When some fetch windows of an account succeed and one fails, `runAccountSync` still writes a review session with the rows that were fetched and emits `account-error` with `missingWindows` (including any remaining windows skipped after a non-retryable or `auth` failure). No balance check is saved for a partly synced account ([#178](0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md)).
2. Retrying a partly synced account sends `windows` (the missing date windows, validated in `POST /api/sync` to be non-overlapping, at most 12 entries, and within the 12-month lookback cap). `runAccountSync` fetches those windows directly without re-splitting month-end-clamped windows, preserves `missingWindows` if a retry fails completely, and merges any prior waiting session's rows into the new retry session so `/review` holds all windows together.
3. On any partial sync or `windows`-limited retry, `matchTransactions` passes `fetchedWindows` (the windows actually fetched) to `isSettledWithOther`. A fallback-keyed ledger owner (`isFallbackKey`) dated outside `fetchedWindows` is never released.

**Alternatives considered.**
- Retry the entire lookback on failure. Not chosen: it repeats bank sign-ins that already succeeded (risking Isracard 429 blocks and Hapoalim SMS prompts).
- Rely on `/review` loading multiple waiting sessions per account. Not chosen: `waitingSession` ([#101](0101-every-sync-writes-its-own-session-never-reusing-an-open-one.md)) intentionally takes one latest session per account, so merging the prior waiting session into the retry session keeps that invariant intact.

**Consequences.**
- `SyncProgress` shows "Partly synced · missing …" alongside any error-type chip (`blocked`, `config`, `tokenExpired`, `auth`) and offers Retry only when `offersManualRetry` allows it.
- Fallback-keyed owners in unfetched windows stay held until a sync fetches their dates.
