# 101. Every sync writes its own session, never reusing an open one

- **Status:** Amended by [#1084](1084-close-superseded-sessions-and-bind-each-session-to-its-budget.md)
- **Date:** 2026-11-15
- **Area:** Worker and jobs
- **Amends:** [#72](0072-one-rule-decides-which-session-is-waiting-for-an-account.md)
- **Since then:** [#1084](1084-close-superseded-sessions-and-bind-each-session-to-its-budget.md) closes superseded open sessions in the server when a newer session is written, rather than leaving them `pending_review` on disk.

**Context.** On 2026-11-15 the owner ran "Sync all" twice, in the morning and in the afternoon, with a 1-month lookback both times. The morning run left an open session with no rows for every account. In the afternoon, two Isracard cards each had one new row. The sync screen said "1 new" on both, but `/review` showed 0 transactions.

The cause was a rule from the first real-sync pipeline (Phase 6, #29). Before writing a session, `runAccountSync` looked for an open session of the same account with the same fetch range. If it found one, it returned that session's id and wrote nothing. The rule assumed that the same account and range give the same data. They do not: a bank posts rows during the day, and YNAB changes too. Two syncs on the same day with the same lookback have the same range, so the afternoon run handed back the empty morning session. The `account-done` event still carried the fresh counts, which is why the sync screen and review disagreed. The afternoon run's timing report showed every account's `write` step at 0 ms, and no session file was written.

**Decision.**
1. `runAccountSync` writes a new session on every run that fetches. It never looks for an existing one. The `listExistingSessions` dependency, `ExistingSessionRef`, `buildExistingRefs` and the worker's `setup.existingSessions` step are gone.
2. The newest session supersedes the older open ones of the account, as [#72](0072-one-rule-decides-which-session-is-waiting-for-an-account.md) already decides across days. Two syncs on one day are no different from two syncs on two days.
3. A same-day case in `web/src/scenarios/superseded-session.scenario.test.ts` pins the incident: a re-sync over the same range shows its new row in the session `/review` loads and in the dashboard count.

**Alternatives considered.**
- Reuse the open session only when the fresh fetch gives exactly the same review rows. It would keep a half-done review's approvals when nothing changed. Not chosen: it adds a row-identity comparison to keep a benefit that a next-day sync already does not have.
- Write a fresh session and copy approvals and edits from the open one onto the same bank rows. Nothing would be lost. Not chosen now: it is a larger change to the review-state model. It is still possible on top of this decision.

**Consequences.**
- Re-syncing an account in the middle of its review drops that review's approvals that were not yet imported, because `/review` now opens the new session. A next-day sync already did this.
- Every sync writes one session file per account it fetches, including accounts with nothing to review. Superseded open sessions stay on disk as `pending_review`, and now accrue once per sync instead of once per day. Only `waitingSession` knows they are superseded: `/sessions` still lists each as active, and the import route accepts one. #72's first alternative, closing them when the worker writes a newer one, is the follow-up.
- The worker no longer loads every open session file at the start of a job, which took 162 ms on the incident run. The "Sync all" benchmark drops its 200 ms simulated cost: 3m 23.6s.
- Anything that wants to skip a write because "nothing changed" must compare the data, never the request's parameters.
