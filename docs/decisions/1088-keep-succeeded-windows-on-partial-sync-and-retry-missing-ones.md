# 1088. Keep succeeded windows on partial sync and retry missing ones

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Sync and matching
- **Amends:** [#104](0104-a-pending-charge-s-reconciliation-releases-its-row-once-the-charge-posts.md)

**Context.** A lookback longer than a provider's per-request limit is split into several windows, each its own bank sign-in (`splitDateRange`, [#82](0082-anchor-every-fetch-window-to-the-lookback-start-not-the-previous-window.md)). Previously, if one window failed, `runAccountSync` threw and discarded the rows from every window that had already succeeded. A new user's first sync is often a long lookback, so a single timeout or transient error hid all their fetched transactions.

**Decision.**
1. When some fetch windows of an account succeed and one fails, `runAccountSync` still writes a review session with the rows that were fetched and emits `account-error` with `missingWindows` (including any remaining windows skipped after a non-retryable or `auth` failure). No balance check is saved for a partly synced account, nor from a retry of missing dates, whose capture has holes ([#178](0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md)).
2. Retrying a partly synced account sends `windows` (the missing date windows, non-overlapping, at most 12 entries) together with `priorSessionIds` naming the partly synced session. `POST /api/sync` applies no date limit: the worker refuses, before any sign-in, a retry whose session is not a partly synced one, is finished, is not the account's newest session of any status, or whose recorded `missingWindows` are not exactly the request's (so a retry of the oldest window still works after midnight). `runAccountSync` fetches those windows without re-splitting month-end-clamped windows and preserves `missingWindows` if a retry fails completely. A partial session stores every bank row each succeeded window returned, in fetch order (`partialSync.fetchedRows`); a retry merges them with the new windows' rows by window start and matches the whole lookback again in one pass, so every bank row keeps its first-pass YNAB claim. Review edits are carried by bank-row identity only while it is unambiguous: the identity is every field the bank sent, a new row is carried only while there are exactly as many identical rows as before, and a pending update only while its YNAB row is unchanged. The worker reads the prior session again after its last wait, and the retry's session names it (`retryOf`), so the server carries over any edit saved since then, under both session locks, as it closes the old one. A retry that fails keeps naming the session, its missing dates and its counts. A retry whose session is finished or superseded fails as `stale`, which offers no Retry.
3. On any partial sync or `windows`-limited retry, `matchTransactions` passes `fetchedWindows` (the windows actually fetched) to `isSettledWithOther`. A fallback-keyed ledger owner (`isFallbackKey`) dated outside `fetchedWindows` is never released.

**Alternatives considered.**
- Retry the entire lookback on failure. Not chosen: it repeats bank sign-ins that already succeeded (risking Isracard 429 blocks and Hapoalim SMS prompts).
- Rely on `/review` loading multiple waiting sessions per account. Not chosen: `waitingSession` ([#101](0101-every-sync-writes-its-own-session-never-reusing-an-open-one.md)) intentionally takes one latest session per account, so merging the prior waiting session into the retry session keeps that invariant intact.

**Consequences.**
- `SyncProgress` shows "Partly synced · missing …" alongside any error-type chip (`blocked`, `config`, `tokenExpired`, `auth`) and offers Retry only when `offersManualRetry` allows it.
- Fallback-keyed owners in unfetched windows stay held until a sync fetches their dates.
