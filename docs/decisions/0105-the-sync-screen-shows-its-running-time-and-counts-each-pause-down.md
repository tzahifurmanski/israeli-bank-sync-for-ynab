# 105. The sync screen shows its running time and counts each pause down

- **Status:** Active
- **Date:** 2026-11-15
- **Area:** Worker and jobs
- **Amends:** [#103](0103-the-sync-screen-shows-a-bank-s-pause-between-sign-ins.md)

**Context.** /sync said how long a sync took only once it had ended ("Finished in 1m 48s"). While it ran there was no clock. A bank's pause between two sign-ins ([#103](0103-the-sync-screen-shows-a-bank-s-pause-between-sign-ins.md)) read a fixed "Waiting 45 s" for all 45 seconds, so the screen could not show how far along the pause was. #103 had set a countdown aside because nothing stamped when a pause started. The owner asked for both: a running time, and the pause counting down until the account's sign-in starts (2026-11-15).

**Decision.**
- **The server stamps when a pause ends.** `applyEvent` takes the time the server received the event, as `{ receivedAt }`. On `waiting` it sets the account's `waitUntil` to `receivedAt + waitMs`. `sync-jobs.ts` passes `Date.now()` for every worker line. The reducer still reads no clock: with no `receivedAt`, nothing is stamped. The worker writes the line right before it sleeps, so the stamp is the pause's real end.
- **The snapshot carries times, not durations.** `SyncSnapshot.startedAt` is the job's `startedAt` from the server, the same origin `elapsedMs` already uses. The simulated runner sets its own start time. `AccountStatus.waitUntil` is copied only while the account waits.
- **The screen ticks once a second while the sync runs** (`useNow`, `web/src/hooks/use-now.ts`), and stops when the job ends.
  - The hero shows "Running for 1m 05s" under the activity line until the job ends. After that it shows "Finished in …", as before. Before the first status poll there is no start time and no line.
  - A waiting row counts down: "Waiting 44 s" … "Waiting 1 s", then "Starting…" until its first step arrives. The count is never above the pause's length: the screen's clock can have last ticked before the stamp arrived.
  - With one bank waiting and nothing at work, the line counts down too: "Waiting 44 s before the next Visa Cal sign-in…", then "Starting the next Visa Cal sign-in…". With banks waiting together, the line stays as #103 wrote it, and each row counts its own pause.
  - A "Sync again" re-run counts from its own start, never the first run's.
- The browser and the server read one clock: the app serves only loopback ([#68](0068-bind-to-loopback-and-check-the-host-header-on-every-request.md)). `startedAt` and `finishedAt` already relied on that.

**Alternatives considered.**
- **The browser counts from when it first saw the pause.** It sees a pause up to a poll (1 s) late. A remount, or a second tab attaching to the job with a 409, would start the count again.
- **The worker sends the pause's end in the event.** That changes the worker's event contract and the tests that check exact events. It is no more accurate: the server reads a line as the worker writes it.
- **The server sends durations ("running for 65 s", "39 s left").** Then the screen could only update on a poll. Times let the screen tick between polls.

**Consequences.**
- `applyEvent`'s third parameter is an options object, not a bare number. As a number, a point-free `reduce(applyEvent, …)` would compile and hand the reducer the array index as its receive time. As `{ receivedAt }`, that call does not compile. The OneZero setup errors in `sync-jobs.ts` were the one point-free caller, and now pass each event explicitly.
- `AccountProgress` and `AccountStatus` gain `waitUntil`, and `SyncSnapshot` gains `startedAt`. Old snapshots without them still render: a pause with no stamp shows its fixed length, and a run with no start time shows no running line.
- The simulated runner never pauses, so `next dev` and the simulated Playwright specs never show the countdown. The realsync spec `web/e2e/sync-timers.realsync.spec.ts` drives the real runner over a stubbed wire and covers both timers in Chromium; a real "Sync all" is the canary.
- A worker line is parsed JSON, cast unchecked, so the reducer stamps only a finite, non-negative `waitMs`. Anything else clears an earlier stamp instead of keeping it.
