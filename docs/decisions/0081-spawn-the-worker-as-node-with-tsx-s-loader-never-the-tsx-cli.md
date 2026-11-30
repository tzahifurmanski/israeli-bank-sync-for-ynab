# 81. Spawn the worker as node with tsx's loader, never the tsx CLI

- **Status:** Amended by [#83](0083-run-the-launcher-as-node-with-tsx-s-loader-never-the-tsx-cli.md)
- **Date:** 2026-11-14
- **Area:** Worker and jobs
- **Amends:** [#17](0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md), [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md), [#73](0073-test-the-sync-worker-as-a-real-process-through-a-loopback-only-ynab-override.md)
- **Since then:** The same rule now covers the launcher: `npm run app` runs `scripts/app.ts` as `node --import tsx`, never under the `tsx` CLI ([#83](0083-run-the-launcher-as-node-with-tsx-s-loader-never-the-tsx-cli.md)).

**Context.** On 2026-11-14 a "Docs guards" run (a push to `main` at `043975d`) failed `src/ci/worker-spawn.test.ts` › "SIGTERM during the stagger cancels…": exit code 143 instead of 0. The worker had logged `received SIGTERM`, folded both accounts and written `all-done`, so its run had finished cleanly. The same test passed on the pull request's own run and in `ci.yml` on the same commit.

The server spawned `node_modules/.bin/tsx scripts/sync-cli.ts`. The `tsx` CLI is a supervisor process: it runs the script in a child process and relays signals to it. On SIGTERM it waits 30 ms for the child to report the signal over an IPC socket. If no report comes, it sends the child SIGTERM itself. If there is still no report 30 ms later, it SIGKILLs the child and exits 128 + 15 = 143. The server SIGTERMs the whole process group (`killJobGroup`), so the supervisor and the worker both got the signal. Instrumenting `tsx` (1,000 loaded runs on the owner's Mac, 7 exited 143) showed three ways this goes wrong:

1. The worker is descheduled for more than 30 ms, so the supervisor re-sends SIGTERM. Meanwhile the worker finishes and starts to exit. Node restores the default SIGTERM action during exit, after the `'exit'` listeners run, so the second SIGTERM kills it. The supervisor reports a child killed by SIGTERM as 143. This was the CI failure: `all-done` written, then 143.
2. The worker is descheduled for more than 60 ms, and the supervisor SIGKILLs it. That skips the worker's own 1.5 s cancel grace (#36) completely.
3. The worker's report reaches the supervisor before the supervisor's own SIGTERM handler has armed its wait. The report is dropped, and the supervisor re-sends the signal 30 ms later (14 of the 1,000 runs).

A second defect had the same cause. The worker's parent was the supervisor, not the server, so the parent-pid poll (#36) watched a process that never dies with the server. A server killed outright left its worker running until the worker's next stdout write failed.

**Decision.** The server spawns ONE process, the worker itself: `process.execPath --import <file URL of tsx's loader> scripts/sync-cli.ts`. That is tsx's documented `node --import tsx` mode. The command line lives in `src/sync/worker-command.ts` (`workerCommand`). `web/src/lib/sync-jobs.ts` and `src/ci/worker-spawn.test.ts` both spawn exactly that, so the real-process test cannot drift from production.

The loader is given as an absolute file URL, because the worker's working directory need not contain `node_modules`. `worker-command.test.ts` pins that URL to what Node resolves for the `tsx` package from the project root, so a tsx upgrade that moves its entry fails a unit test instead of a sync. Two real-process tests pin the topology:
- a cancel that finds the worker stopped (SIGSTOP, 300 ms) still ends with the worker's own exit 0, and the stopped process is the spawned pid itself, with no process in between;
- a stand-in server that is SIGKILLed makes its orphaned worker log `parent process died` and cancel within one poll.

**Alternatives considered.**
- *Rerun or loosen the test.* CLAUDE.md treats a test that passes only on retry as a product bug, and this one was.
- *Signal only the supervisor's pid, not the group.* The worker would then get one relayed SIGTERM, but the 30/60 ms SIGKILL heuristic stays.
- *Patch tsx with `patch-package`.* That is a second patched dependency to carry through every upgrade, to keep a process the worker does not need.
- *Make the worker exit faster.* The relay window is set by the supervisor's timers, not by the worker. A worker exiting through `process.exit` still has a teardown window.

**Consequences.**
- Rule: never spawn the worker through the `tsx` CLI, or through any other wrapper process. `workerCommand` is the one definition (`sync-jobs.test.ts` pins the server to it). The real-process tests fail for any process that sits between the server and the worker, not only this one.
- The worker runs on the server's own Node binary (`process.execPath`), not whatever `node` is first on `PATH`.
- Two things tsx's CLI preflight did are gone, and neither mattered: the IPC link to the supervisor, and its filter for Node's loader warnings. Output on stderr was checked and is identical.
- Removing the supervisor also removes its 60 ms SIGKILL, which would have orphaned a logged-in Chromium. Puppeteer starts Chromium in a process group of its own and closes it from the worker's SIGTERM and `'exit'` handlers. A group signal from the server never reaches Chromium, so a SIGKILLed worker leaves it running. The server's own SIGKILL after `KILL_GRACE_MS` still can; that is left for a separate change. The comments in `sync-jobs.ts` that said the group kill reaps Chromium were corrected here.
- The parent-pid poll now works. If the server dies without its exit hook (a crash or SIGKILL), the worker cancels within `PPID_POLL_MS` (2 s), as #36 always intended. Before this change it ran on.
- Revisit if tsx drops `--import` support, or moves the entry that its package `exports` maps `.` to. The unit test catches the second.
