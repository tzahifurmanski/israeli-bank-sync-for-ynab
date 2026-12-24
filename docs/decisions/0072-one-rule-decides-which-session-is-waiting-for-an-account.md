# 72. One rule decides which session is waiting for an account

- **Status:** Amended by [#101](0101-every-sync-writes-its-own-session-never-reusing-an-open-one.md), [#1084](1084-close-superseded-sessions-and-bind-each-session-to-its-budget.md)
- **Date:** 2026-10-06
- **Area:** Web app and review
- **Since then:** [#101](0101-every-sync-writes-its-own-session-never-reusing-an-open-one.md) removed the reuse this Context describes: every sync now writes its own session, so two syncs on one day also leave two open sessions, and this rule picks the newer. [#1084](1084-close-superseded-sessions-and-bind-each-session-to-its-budget.md) now closes older open sessions in the server when a newer one is written.

**Context.** Three parts of the app answer "what is waiting for this account?": the dashboard pill, the sync plan on `/sync`, and `/review`. They answered it three ways (YNA-153).

- The dashboard and the sync plan summed `stats.new + stats.pendingMatches` over every open session of the account.
- `/review` loaded only the latest open session per account. Its comment said this matched the dashboard, which had stopped being true.
- The counts came from `stats`, which is written once at sync time. A partly imported session kept showing its original total.

A new sync reuses an open session only when the account and the fetch date range are identical, and the lookback window slides by a day each day. So syncing an account on two days without reviewing in between leaves two open sessions. The dashboard then showed the sum, with most rows counted twice. `/review` showed only the newer one. After that one was imported, the older session was still open: the dashboard still said "N to review", and Review opened rows that were already in YNAB.

Found by reading the code while writing the architecture doc on 2026-10-05. Not observed on live data.

**Decision.**
1. **One selector.** `waitingSession` in `src/sync/waiting-session.ts` is the only place that decides: per account, take the latest session by `createdAt`, of any status. It is waiting only if it is not done (`isSessionDone`). The dashboard, the sync plan and `fetchSessionsForReview` all call it.
2. **A newer session supersedes an older open one.** An open session that is older than another session of the same account is never counted and never loaded, whether the newer one is open or done.
3. **Counts are live.** `listSyncSessions` adds `waiting` to each summary, counted from the session file: every row not yet `imported`. `stats` keeps its sync-time meaning. The dashboard and the plan read `waiting`.
4. **A skipped row still counts as waiting.** Skipping every row must not calm the account until the review is finished and the session is `closed` ([#58](0058-a-closed-status-ends-a-review-finished-means-imported-or-closed.md)). A scenario pins this.
5. **Account identity** is the session's `ynabAccountId`, with the account name as a fallback for a summary written before the id existed. `/review` is scoped by ids, so it never loads an id-less session; that was already so.

**Alternatives considered.**
- Close the older open sessions when a new one is written. This removes the stale session instead of hiding it. Not chosen now: the worker is the only session creator and would have to write other sessions' files and their ledger captures at sync time. It stays open as a follow-up; nothing here prevents it.
- Keep the sum on the dashboard and make `/review` load every open session. Rejected: the same bank row would appear once per session.
- Count only `pending` and `approved` rows as waiting. Rejected: it contradicts point 4, which is the reason the `closed` status exists.

**Consequences.**
- With two open sessions for one account, the dashboard count equals the number of rows `/review` loads, and after importing that review the account reads up to date.
- An older open session is reachable only from the `/sessions` list. Rows that only it holds are not lost: a bank row that is still not in YNAB is offered again by the next sync that covers its date. A row older than every later sync's lookback is no longer flagged anywhere. That is the cost of point 2, and the reason the first alternative may still be worth doing.
- `/review` loads sessions in the order of the accounts in its scope, not newest first.
- Anything new that asks "is this account waiting?" must call `waitingSession`. Re-deriving the rule is how the three drifted.
