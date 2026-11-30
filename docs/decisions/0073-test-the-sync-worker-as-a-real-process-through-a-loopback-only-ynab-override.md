# 73. Test the sync worker as a real process, through a loopback-only YNAB override

- **Status:** Amended by [#81](0081-spawn-the-worker-as-node-with-tsx-s-loader-never-the-tsx-cli.md), [#129](0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md)
- **Date:** 2026-10-06
- **Area:** Worker and jobs
- **Since then:** The test spawns the shared `workerCommand` (`node --import` with tsx's loader) rather than `node_modules/.bin/tsx`, and pins the process topology: no supervisor process sits between the server and the worker ([#81](0081-spawn-the-worker-as-node-with-tsx-s-loader-never-the-tsx-cli.md)). The loopback check is shared with demo mode's own stand-in variable, `YNAB_SYNC_DEMO_YNAB_URL`, which also needs the demo switch, the demo token and the launcher's marker; this override stays test-only and unwidened ([#129](0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md)).

**Context.** `scripts/sync-cli.ts` is the only place Puppeteer runs and the only session creator. No test executed it (YNA-98). `web/src/lib/sync-jobs.test.ts` replaces `child_process.spawn` with a fake, and the scenario suite runs the worker's core in-process. So nothing checked that `tsx` can load the worker and its `.js`-suffixed imports, the job spec on stdin, that the worker's stdout is something the server's reducer can fold, the exit codes, or the process-lifetime rules.

The incident behind the ticket: a stagger timer created with `unref()` let a real spawned worker exit with code 0 about 130 ms into a 45 second stagger. Nothing in-process can see that. Fake timers and `Timeout.hasRef()` pin the scheduler wrapper, not the event loop ([#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md)).

A first attempt at the test showed why it had not been written: the worker calls YNAB for its once-per-run context before it looks at a single account. Every spec that gets past its own validation reaches `api.ynab.com`, even one with no accounts. Without a way to point the worker somewhere else, only the "bad input" cases can run offline.

**Decision.**
1. **A test spawns the real worker.** `src/ci/worker-spawn.test.ts` runs `node_modules/.bin/tsx scripts/sync-cli.ts`, the command the server uses, in its own process group, with a minimal explicit environment and a temporary sessions directory. Every stdout line is folded through the real `applyEvent`.
2. **The worker's YNAB client can be pointed at this machine, and nowhere else.** `YnabClient` takes an optional `baseUrl`. `scripts/sync-cli.ts` reads `YNAB_SYNC_TEST_YNAB_BASE_URL` through `resolveYnabBaseUrl` (`src/sync/ynab-base-url.ts`), which accepts only `http://127.0.0.1:<port>` or `http://localhost:<port>` and throws on anything else, before any request. The client itself reads no environment variable.
3. **The override is test-only.** Only the spawned-worker test sets it, in the child's own environment. It is never set for a real run.
4. **No scraper seam was added.** An account whose provider is not enabled for web sync fails before a scraper is constructed, and that is enough to reach the per-account loop, the stagger and the cancel path.

**Alternatives considered.**
- A fetch stub loaded into the worker with `NODE_OPTIONS=--import`. Rejected: no product change, but if the stub fails to load the worker falls through to the real network without anyone noticing.
- A base-URL override with no host restriction. Rejected: the worker sends the YNAB token to that host.
- Reading the variable inside `YnabClient`. Rejected: the web server and the MCP server use the same client and must not gain an environment switch.
- Reordering the worker so that a job with no accounts makes no YNAB call. Not done: it would make one case reachable and leave the stagger and cancel cases, the reason for the ticket, out of reach.

**Consequences.**
- The stagger keep-alive rule now has a test that goes red when the timer is `unref`'d, as does a cancel during the stagger.
- The web server hands its whole environment to the worker. If the variable were set in the shell that starts the server, the worker would send the real YNAB token to a port on this machine. The loopback restriction is what bounds that; passing the worker an allow-listed environment (YNA-165) would remove it.
- If the wiring in `sync-cli.ts` is ever broken, the test would call the real API with a fake token. It would fail, but only after reaching the network. The test asserts the exact list of requests its fake received, which makes that visible.
- The test needs no browser, no `op` and no network, and takes about five seconds.
