# 132. The sync worker ends itself once its output has flushed

- **Status:** Amended by [#171](0171-run-ci-on-linux-only.md)
- **Date:** 2026-11-28
- **Area:** Worker and jobs
- **Amends:** [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md)
- **Since then:** A pipe write is asynchronous on Linux too, so the 2 MB test asserts the queued output on every platform, not only on macOS ([#171](0171-run-ci-on-linux-only.md)).

**Context.** YNA-204. A real sync of four accounts in three bank lanes (a bank, an API bank, and two cards on one login) reached `done`, and its worker wrote its timing report. About 40 seconds later the worker process was still alive, with no children and no sockets, and it then exited. A job is busy until its worker process has closed ([#76](0076-a-sync-job-is-busy-until-its-worker-process-has-closed.md)), so a sync started in that time must kill the old worker or wait for it. A worker still alive 30 seconds after its job ended gets the server's linger kill: a SIGTERM, which a finished worker only logs, then a SIGKILL five seconds later.

The first suspect was a same-bank pause armed for the second card on the shared login. A card that shares a sign-in never pauses ([#99](0099-accounts-on-one-bank-login-share-its-sign-in.md)). The real worker was run on that shape in demo mode (the demo bank, the stand-in YNAB on 127.0.0.1, the second card sharing the first card's sign-in): it wrote no `waiting` event, armed no pause, and closed 11 ms after `all-done`. Every pause the worker arms is awaited by its lane before the lane ends, so no pause can outlive the job.

The cause was elsewhere. The worker ended by returning from `main` and letting Node's event loop drain, so it lived as long as the last timer armed anywhere in the process. The scraper library (`israeli-bank-scrapers`, `lib/helpers/waiting.js`) leaves timers armed:
- `waitUntil` races the wait against a timeout and never clears the timeout's timer. A wait that succeeds at once still holds the process until its timeout. Hapoalim's post-login redirect wait is 120 s (patch hunk 3), so a run that ends sooner than 120 s after Hapoalim's sign-in lingers for the rest. Max's is 20 s, and Visa Cal's waits are 10 s each.
- A wait whose timeout fires keeps polling. The poll stops only when its test passes or throws. A test that does neither keeps a draining process alive for good, and only the server's linger kill would end it.

Measured: the library's own `waitUntil` with a 3 s timeout, resolved at once, kept a bare Node process alive for 3,002 ms. One whose test never passed was still polling 4 s later, long after its 0.5 s timeout. In the real worker, a 20 s leftover from that function kept the process alive 16,337 ms after `all-done` (the job took about 3.7 s).

The incident run's timing report was not at hand, so which timer held that worker is not proven. Hapoalim's fits: it outlives any run that ends less than 120 s after the Hapoalim sign-in, and under the server such a worker lives until the linger kill's SIGKILL, 35 s after its job ended.

**Decision.**
- When its run is done (the sessions, `all-done` and the timing report written), the worker ends itself with `exitWhenFlushed` (`src/sync/worker-lifecycle.ts`), called from `scripts/sync-cli.ts`. It never relies on the event loop draining.
- `exitWhenFlushed` writes an empty chunk to stdout and to stderr and calls `process.exit` once both callbacks have fired. A stream writes in order, so that callback comes after every earlier line on it has reached the OS. A pipe write is asynchronous on macOS and `process.exit` drops what is still queued: measured, a bare exit after 2 MB of stdout delivered 0 of 20,000 lines. A callback carrying an error (the reader is gone) still counts as flushed.
- The finished path has no fallback timer. Exiting with lines still queued would lose them, and the server keeps reading until the worker closes. The startup-crash path (`main().catch`) uses the same exit and keeps its `DIE_FLUSH_MS` bound, as the guards' `die()` does.
- The pause rules are unchanged. A card that shares its login's sign-in still never pauses and never emits `waiting`.

**Alternatives considered.**
- **Clear or cancel the pending pause when a lane has no further sign-in.** That was the suspected cause, but no such pause exists: every pause is awaited before its lane ends. This would have changed nothing.
- **Patch the library so `timeoutPromise` clears its timer and a timed-out poll stops.** That fixes one source of stray timers, at the cost of an eighth patch hunk carried through every upgrade. Any other dependency's timer, or a browser the library failed to close, would still hold a draining worker open. The explicit exit covers all of them. Fixing the library upstream is still worth doing, for the MCP server and the fallback scripts.
- **`process.exit` right after the last write.** That loses queued output, as measured above.
- **Find and `unref` the leftover timers.** They belong to library code the worker cannot reach.
- **Have the server kill the worker once `all-done` arrives.** A kill can cut the lines the worker has not flushed yet, such as its timing report's diagnostics, and only the worker knows when its output has gone. The server's 30 s linger kill ([#76](0076-a-sync-job-is-busy-until-its-worker-process-has-closed.md)) stays as the backstop.

**Consequences.**
- A finished worker closes within milliseconds of its last line. The next sync no longer meets the previous worker, and the linger kill no longer fires after a normal run.
- Rule: the worker's lifetime is its own work. A finished run must never depend on the event loop draining, and it exits only once stdout and stderr have flushed. The guards' forced exits (`die()`: the cancel grace, a crash, a closed stdout) are unchanged and still wait only for their own stderr line.
- [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md)'s timer rule still holds while the run is under way. The stagger sleep and the grace exit must keep the process alive, and the ppid poll must not. "So a finished worker exits" is now this decision's explicit exit, not a drain.
- `src/ci/worker-exit.test.ts` pins both halves on real processes and real timers. A demo-mode worker whose last card shares a login, with the library's own leftover timer preloaded, writes no `waiting` and closes within 2 s of `all-done`. A child that writes 2 MB to each stream behind an unread pipe and then calls `exitWhenFlushed` delivers every line. With the flush wait removed, that test fails on macOS (0 of 20,000 stdout lines). On a platform whose stdout pipe blocks, nothing can be queued, so it can only pass there.
- The MCP server and the fallback scripts still run the library unchanged. In the long-running israeli-banks MCP server, a leftover timer costs nothing, but a timed-out wait whose test never passes or throws would keep polling until the server restarts. That was not measured.
- `src/sync/sync-all-benchmark.test.ts` is unchanged: no login, pause or lane moved.
