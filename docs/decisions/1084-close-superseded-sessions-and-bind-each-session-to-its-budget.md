# 1084. Close superseded sessions and bind each session to its budget

- **Status:** Amended by [#1088](1088-keep-succeeded-windows-on-partial-sync-and-retry-missing-ones.md)
- **Date:** 2026-12-24
- **Area:** Web app and review
- **Amends:** [#72](0072-one-rule-decides-which-session-is-waiting-for-an-account.md), [#101](0101-every-sync-writes-its-own-session-never-reusing-an-open-one.md)
- **Since then:** [#1088](1088-keep-succeeded-windows-on-partial-sync-and-retry-missing-ones.md) leaves an older session open, without the rows that were fetched again, when the newer one is partly synced and the older one still holds rows of its missing dates.

**Context.** Two gaps in what a session file records and how its lifecycle ends:
1. `waitingSession` ([#72](0072-one-rule-decides-which-session-is-waiting-for-an-account.md)) hid older open sessions from the dashboard, sync plan and `/review`, but left them `pending_review` on disk and active on `/sessions`. Every re-sync ([#101](0101-every-sync-writes-its-own-session-never-reusing-an-open-one.md)) left another open file behind.
2. `getBudgetId()` is the only reader of `YNAB_BUDGET_ID`, so restarting the server with a different budget between a sync and its import sent the session's creates and pending updates to the wrong budget.

**Decision.**
1. **Close superseded open sessions in the server.** When the sync worker emits a `session` event for a newly written session, the server (`closeSupersededSessionsFor` in `web/src/lib/session-store.ts`) closes any older open sessions of the same account via `mutateSession` (`status: 'closed'`, `finishedAt`, `superseded: true`), so each close holds the per-session lock and never races an in-flight import or row edit. When a superseded `partially_imported` session has `ledgerCaptured !== true`, `closeSupersededSessionsFor` also captures its reconciliation decisions and sets `ledgerCaptured = true`.
2. **No ignores on superseded sessions.** A superseded session was never reviewed, so `superseded: true` tells `POST /api/sessions/[id]/close` to skip `captureIgnores` while still allowing `captureDecisions` retries for any `partially_imported` rows.
3. **Bind each session to its budget.** `createSyncSession` records `budgetId` on the session. `POST /api/sessions/[id]/import` checks `session.budgetId` against `getBudgetId()` under the session lock and refuses with `409` (redacted in logs via `logAs`) if they differ; creates and updates use `session.budgetId ?? getBudgetId()`. Legacy sessions without `budgetId` still load and import against `getBudgetId()`.

**Alternatives considered.**
- Close older sessions inside the sync worker. Rejected: the worker is a separate OS process and does not share the server's `mutateSession` lock, so it could race an in-flight import.
- Leave `ledgerCaptured = true` on superseded sessions instead of adding `superseded: true`. Rejected: that would block reconciliation capture retries on a `partially_imported` session whose import-time capture failed.

**Consequences.**
- Superseded sessions turn `closed` and read-only on `/sessions`, and become eligible for session retention ([#125](0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md)). Superseded sessions with no imported row are left out of the three-newest-finished retention slots so regular unreviewed syncs do not evict real imported history.
- Switching `YNAB_BUDGET_ID` after a sync refuses importing the old-budget session until `YNAB_BUDGET_ID` is switched back or the account is re-synced. Known limit: when `YNAB_BUDGET_ID` is unset, `getBudgetId()` returns `'last-used'`, so the session records `'last-used'` and the check compares that alias rather than a resolved budget UUID.
