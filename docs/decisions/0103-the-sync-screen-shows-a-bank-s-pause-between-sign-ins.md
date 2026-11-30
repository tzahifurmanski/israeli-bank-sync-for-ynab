# 103. The sync screen shows a bank's pause between sign-ins

- **Status:** Amended by [#105](0105-the-sync-screen-shows-its-running-time-and-counts-each-pause-down.md)
- **Date:** 2026-11-15
- **Area:** Worker and jobs
- **Amends:** [#102](0102-sync-every-bank-at-once-one-lane-per-bank.md)
- **Since then:** The owner asked for the countdown this decision set aside. The server now stamps when each pause ends, the rows and the line count down to it, and the hero shows how long the sync has been running ([#105](0105-the-sync-screen-shows-its-running-time-and-counts-each-pause-down.md)).

**Context.** After every bank started syncing at once ([#102](0102-sync-every-bank-at-once-one-lane-per-bank.md)), the owner's first real runs showed /sync with every account done or queued for 30–40 s, under "Starting sync…" (2026-11-15). Nothing was stuck. Visa Cal and Isracard were each waiting out the 45 s pause before their second sign-in, and the two pauses overlapped. The pause runs before the next account starts, so that account still read "Queued". With no account active, the line fell back to "Starting sync…". Every pause had looked like this before, but one at a time, between other accounts' work. With the banks at once, the pauses merged into one stretch where nothing seemed to move.

**Decision.**
- Before a lane's pause, the worker emits `waiting` for the account that will sign in after it, with the pause's length (`waitMs`). The reducer puts that account in a `waiting` phase until its first step. A cancel during the pause ends it like any unfinished account.
- The account's row reads "Waiting 45 s" instead of "Queued". A waiting account is not active: it starts no step and adds nothing to the progress bar.
- With no account active, the line names what the sync waits for: "Waiting 45 s before the next Visa Cal sign-in…", or "Waiting before the next Visa Cal and Isracard sign-ins…" when banks pause together. An account at work still takes the line first.
- Once any account has started, the line falls back to "Syncing…". "Starting sync…" is only for a job where every account is still queued.
- A pause inside an account is not announced: between its own fetch windows, or before a Cal retry. The account is already at its fetch step there, and the line says so.

**Alternatives considered.**
- **A countdown.** The worker's clock is injected once per run and the reducer has no clock, so a countdown needs a start time stamped somewhere new. The fixed length answers the question the screen raised: what the sync is doing.
- **Showing the pause on the account that just finished.** The pause belongs to the next sign-in, and with shared sign-ins the account before it may be a different login altogether.
- **Only changing the "Starting sync…" fallback.** "Syncing…" over a screen where nothing moves still does not say why.

**Consequences.**
- The event contract gains a `waiting` type and a `waitMs` field, and the account phases gain `waiting` (`sync-events.ts`, `job-state.ts`, `sync-runner.ts`). The server folds the event through the same reducer, so no other code path changes.
- The simulated runner never pauses, so `next dev` and the Playwright suite never show the state. The unit and component tests cover it.
