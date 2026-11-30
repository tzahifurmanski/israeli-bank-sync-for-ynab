# 76. A sync job is busy until its worker process has closed; silent work is bounded

- **Status:** Amended by [#122](0122-config-errors-name-the-file-the-place-and-the-fix.md)
- **Date:** 2026-10-06
- **Area:** Worker and jobs
- **Amends:** [#35](0035-run-one-sync-job-at-a-time-a-second-start-attaches.md)
- **Since then:** A worker whose stdout held nothing but `job-error` lines (a rules file it cannot use, written before any login) also gives its OneZero tokens back on close; any other stdout still keeps them spent ([#122](0122-config-errors-name-the-file-the-place-and-the-fix.md)).

**Context.** One sync job runs at a time, because two scrapers logged in to the same bank is how an account gets blocked ([#35](0035-run-one-sync-job-at-a-time-a-second-start-attaches.md)). The rule was kept by looking at a job's status. The two quality reviews of October 2026 found that a status is not the same thing as a process (YNA-159, YNA-130, YNA-93):

- **Cancel, then Sync, could run two workers.** A cancel marked the job `cancelled` at once and killed the worker with SIGTERM, then SIGKILL five seconds later. A new start looked only at statuses, found none running, and spawned while the first worker and its Chromium could still be alive.
- **Several things could hang forever.** The OneZero identity calls had no timeout. A worker that stopped making progress kept its job `running`, and every later sync was refused with a 409 until someone cancelled. The browser's status poll had no timeout, so a hung connection never counted towards "lost contact".
- **A failed spawn spent the OneZero token.** The one-login token was marked used before the worker was known to run.
- **Errors while reading the worker's output were swallowed**, and its line buffer had no bound.

The first version of the fix made a start wait for the previous worker to close. An adversarial review then showed, with tests, that this alone was not enough:

- A start that was waiting could be cancelled and still spawn afterwards, running a full sync while the screen said cancelled.
- With one start waiting and cancelled, a third start saw nothing running, waited only on the first worker, and both then spawned.
- A job that finished by its events while its process stayed alive was pruned after ten minutes with the process still running, and the exit hook skipped it.

**Decision.** The invariant is about processes: **at most one live worker process, ever.**

1. **Busy means "has a live child".** An entry records whether its child has closed. `close` is the signal, not `exit`, and a spawn that fails without a pid counts as closed.
2. **Every start has an explicit pre-spawn phase** that ends when it has spawned or given up. A cancel that arrives in that phase sets a flag. The start re-checks the flag after every `await` and, when cancelled, ends without taking a OneZero token and without spawning.
3. **A start waits for every other entry that could still produce or own a process**: first for its pre-spawn phase to end, then for its child to close. The whole set is re-evaluated after each wake. The wait is bounded (the kill grace plus three seconds). At the bound the start fails with a message and does not spawn.
4. **A finished job's leftover process never blocks a sync.** A start group-kills the live child of any terminal job before waiting for it. A job that turns terminal while its child is alive also gets 30 seconds, after which the child is group-killed.
5. **Nothing forgets a live child.** `pruneJobs` skips an entry whose child is alive. The server's exit hook signals every live child, whatever its job's status. If anything throws after the spawn, the entry is kept, the child is killed and the job ends as failed.
6. **Silence is bounded.** A worker that writes no event line for 40 minutes is group-killed and its unfinished accounts fail with a message. Only stdout event lines count. Stderr does not: a hung scraper can keep writing to it.
7. **Requests are bounded.** OneZero identity calls time out after 30 seconds, as a whole-request deadline, and a response over 1 MiB is refused. The browser gives its status poll and its cancel request 15 seconds each and its start request 30. A poll that times out counts towards the "lost contact" limit.
8. **A OneZero token is given back only when the worker cannot have logged in**: the spawn failed without a pid, something threw before the spawn, or the worker closed without writing a single byte to stdout. Its first event comes before any login, and `close` fires only after its output is drained.
9. **Output is read safely.** Stdout is decoded with a `StringDecoder`, so a Hebrew name split across two chunks is not corrupted. A line over 1 MiB is dropped and logged once without its content. A malformed line and a reducer failure are each logged, redacted, at most five times per job.

**Why 40 minutes.** The longest silent stretch of a healthy worker is a stagger between two logins (up to 10 minutes, `MAX_STAGGER_MS`) followed directly by an interactive Hapoalim login (up to 10 minutes). The bound is twice that. It was derived by reading the worker, not measured on a slow real sync.

**Alternatives considered.**
- Refuse a start while a previous worker is dying, with a 409. Rejected: the screen would attach to a cancelled job, and "Cancel, then Sync again" is a normal thing to do. Waiting a few seconds is what the user means.
- Count stderr as progress. That was the first version. Rejected in review: Chromium and Puppeteer write to stderr while hung.
- Give the token back whenever a job fails early. Rejected: a token that was used and is then marked fresh produces a failed login and a confusing error. Only the three cases in point 8 are certain.
- A per-phase watchdog with tighter bounds. Not done: the worker would have to announce each wait, and a wrong bound kills a real sync, which costs a phone call for OneZero and a login for everyone else.

**Consequences.**
- "Cancel, then Sync" starts the new worker only after the old one has closed, typically within a second or two.
- A process that survives SIGKILL would keep its entry forever and every start would fail with "still shutting down". That is deliberate: orphaning it would be worse. A restart of the app clears it.
- The OneZero routes still show their generic failure text for a timeout. A clearer sentence is tracked separately.
- The 40 minute bound must be revisited if `MAX_STAGGER_MS` or the interactive login timeout grows.
- Lifecycle changes here are tested on real timers, with a fake child that counts how many are alive at once. Every such test asserts that the count never exceeds one.
