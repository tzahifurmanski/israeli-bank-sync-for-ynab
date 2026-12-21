# 154. A failed account can be retried from the sync screen

- **Status:** Active
- **Date:** 2026-12-16
- **Area:** Web app and review

**Context.** A "Sync all" finished with every account synced but one: a Hapoalim checking
account whose sign-in stalled ("Sign-in failed — check the saved password"). For an interactive
bank that message also covers an SMS or "verify you are human" step in the browser window that
was not finished in time, so a second try often works. The sync screen offered only "Review N
transactions" or "Back to dashboard"; trying again meant going home and starting a new sync for
that account. The screen already re-ran a subset of accounts in one case: after a OneZero token
refresh, "Sync again" starts a job for the expired accounts alone and folds its rows back in,
keeping the others' results (`syncExpiredAgain`).

**Decision.** The sync screen offers a Retry for a failed account, through the same re-run path.
Each retryable failed row shows a "Retry" button beside its error chip, and when more than one
row can be retried, "Retry failed (N)" sits beside the main button (beside "Back to dashboard"
when every account failed). A retry starts a new job for those accounts alone; their rows go back
to queued and fill in live, the other rows keep their last result, and the Review button counts
the retried accounts' work. The rules:

- Only once the job is over (`onDone`), never while another account is still syncing: the
  server runs one job at a time, and a new job's start cancels the one in flight.
- Never after a job-level failure (the runner's `onError`, or a `jobError` such as credentials
  not loaded): a per-account retry cannot fix it.
- Never for a `blocked` failure (a block lasts days and every new sign-in feeds the bank's bot
  score; waiting is the only fix), a `config` failure (it fails the same way until the file is
  fixed), or `tokenExpired` (it has its own Refresh token → Sync again flow). `offersManualRetry`
  in `src/sync/sync-events.ts` is the one rule.
- A person starts every retry: one click, one sign-in per account. Nothing retries on its own,
  so the automatic Visa Cal sign-in retry (DECISIONS #96, #106) is unchanged and not widened.

**Alternatives considered.** A retry for every failure, `blocked` included: it would invite
repeated sign-ins to a bank that is already refusing them. Retrying while the rest of the job
runs: it would cancel the accounts still syncing. Retrying the whole plan: every account would
sign in again, which costs a bank login each and, for OneZero, a token. An automatic retry of
stalled sign-ins in the worker: rejected in DECISIONS #96 and #106 for every bank but Visa Cal.
Retrying a lost or never-started job from the "Sync failed" screen: a different case (the job may
still be running on the server), left for its own change.

**Consequences.** A retry is the same as starting a sync for those accounts from the dashboard:
it writes its own session (DECISIONS #72, #101) and, inside the new job, each bank's lane keeps
its pause between sign-ins (DECISIONS #102). A new error type must be placed in or out of
`offersManualRetry`'s exclusions on purpose; it is retryable by default. The screen tests in
`sync-progress.test.tsx` pin each rule.
