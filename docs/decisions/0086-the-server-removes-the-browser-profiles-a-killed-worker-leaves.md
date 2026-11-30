# 86. The server removes the browser profiles a killed worker leaves behind

- **Status:** Amended by [#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md)
- **Date:** 2026-11-14
- **Area:** Worker and jobs
- **Amends:** [#84](0084-kill-the-browsers-own-process-group-when-the-sync-worker.md)
- **Since then:** The worker no longer inherits the server's environment: it gets an allow-list, with `PUPPETEER_TMP_DIR` set on top ([#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md)).

**Context.** Puppeteer gives every Chromium a temporary profile directory (`puppeteer_dev_chrome_profile-*`, by default in the OS temp directory). It holds the bank session's cookies and storage. Only Puppeteer's handlers inside the worker delete it: on a clean close, and on SIGTERM. A worker that is SIGKILLed (the cancel escalation, the 40-minute watchdog), runs out of memory or crashes runs none of them, so the profile stayed on disk until the OS cleaned its temp directory, which takes days on macOS. Measured on 2026-11-14 with Chrome for Testing 127 on `about:blank`: the profile was kept after a SIGKILL and removed after a SIGTERM. [#84](0084-kill-the-browsers-own-process-group-when-the-sync-worker.md) and [#85](0085-chromium-talks-to-the-worker-over-a-pipe-and-dies.md) end the browser itself, and both left this as their remaining gap.

**Decision.**
1. **Every worker gets a private directory for its browser profiles.** Just before the spawn, `startSyncJob` (`web/src/lib/sync-jobs.ts`, rule 12) creates one with `mkdtemp` in the OS temp directory (`ynab-sync-browser-*`, mode 0700). It passes the path in the worker's environment as `PUPPETEER_TMP_DIR`. Puppeteer reads that variable (`configuration.temporaryDirectory`) and makes each profile inside it. Nothing else changes: Puppeteer still treats each profile as temporary and deletes it on its own clean paths.
2. **The server removes the directory when the worker is gone.** `markClosed` removes it, contents and all, right after it SIGKILLs the worker's reported children (#84), so no browser is still writing into it. The exit hook removes it for a live worker, and a start that throws before it has a child removes it at once. The removal is synchronous (the exit hook cannot wait), retries briefly on `ENOTEMPTY`, and logs a failure without failing the close.
3. **Only a directory the server created is ever removed.** The path lives on the job entry and comes from `mkdtemp`, never from the worker's output or a name pattern.

**Alternatives considered.**
- *Have the worker report its profile path and the server delete it.* Rejected: the path would come from a stdout line, and a corrupted stream would then choose what the server deletes recursively. Under this decision the server deletes only what it made.
- *Give Chromium a `--user-data-dir` of our own.* Puppeteer then treats the profile as not temporary and never deletes it, so the worker would need its own cleanup on every path. One directory per worker would also share cookies between logins in the same job, unless each launch made its own. `PUPPETEER_TMP_DIR` keeps Puppeteer's per-launch profiles and its own cleanup unchanged.
- *Sweep stale `ynab-sync-browser-*` directories when the server starts.* Not done: the owner's live app, a dev server and the e2e servers share the OS temp directory, and a sweep could delete a live job's profile on another server.

**Consequences.**
- A SIGKILLed or crashed worker no longer leaves bank cookies on disk once the server sees it close. If the server itself is SIGKILLed, no exit hook runs and the directory stays until the OS cleans its temp directory. That is the remaining gap.
- Every profile path now has one more level: `<temp>/ynab-sync-browser-XXXXXX/puppeteer_dev_chrome_profile-XXXXXX`. Chromium keeps its singleton socket outside the profile, so the longer path does not matter.
- `PUPPETEER_TMP_DIR` from the server's own environment is overridden for the worker.
- Tests. `web/src/lib/sync-jobs.test.ts` covers the server: the private directory per spawn, its removal after the reap, and every other path that removes it (listed in `docs/STATUS.md`). `src/ci/worker-spawn.test.ts` runs the real worker and Puppeteer, and goes red if Puppeteer stops putting its profile inside the `PUPPETEER_TMP_DIR` it is given.
- When upgrading Puppeteer, check that `PUPPETEER_TMP_DIR` still sets where temporary profiles go. The real-process test fails if it does not.
- Written as 85 on top of PRs #181 and #180. Renumbered to 86 after PR #179 merged as #83, which moved PR #180's reap to [#84](0084-kill-the-browsers-own-process-group-when-the-sync-worker.md) and PR #181's pipe to [#85](0085-chromium-talks-to-the-worker-over-a-pipe-and-dies.md).
