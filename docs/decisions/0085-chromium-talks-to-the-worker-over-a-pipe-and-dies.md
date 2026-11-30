# 85. Chromium talks to the worker over a pipe and dies with it

- **Status:** Active
- **Date:** 2026-11-14
- **Area:** Worker and jobs
- **Amends:** [#84](0084-kill-the-browsers-own-process-group-when-the-sync-worker.md)

**Context.** [#84](0084-kill-the-browsers-own-process-group-when-the-sync-worker.md) found that Puppeteer starts Chromium detached, in a process group of its own, so a sync worker that is SIGKILLed or crashes leaves its browser running, possibly signed in to a bank. Its fix is a reap: the worker reports every child it spawns, and the server kills the group of each one still running when the worker closes. That decision also measured a stronger fix and left it as the recommended follow-up, because it changes the transport of every bank login: Puppeteer's pipe transport.

Until now Puppeteer reached Chromium over a WebSocket on a port Chromium opened (`--remote-debugging-port=0`). A browser on a port cannot tell that the process driving it has died. The reap closes that gap only when the report reached the server (it can be lost if the worker dies in the tick after the spawn) and the server is there to act on it, and it signals a pid the OS could in principle have handed out again.

**Decision.**
1. **Every Chromium the worker launches gets `--remote-debugging-pipe`.** `WORKER_BROWSER_ARGS` in `src/sync/sync-cli-core.ts` holds the flag, and `makeScraperSelector` passes it to both of the worker's clients: the headless default, and the visible one for `INTERACTIVE_PROVIDERS` (Hapoalim, Isracard, Amex). `ScraperFactoryConfig.args` is required, so no worker scraper can be built without it.
2. **The flag travels with no patch.** `ScraperClientConfig.args` (`mcp-servers/israeli-banks/src/scraper-client.ts`) hands a copy to the library's `args` option, which `israeli-bank-scrapers` 6.7.1 passes straight to `puppeteer.launch`. puppeteer-core 22.15.0's `ChromeLauncher` then adds no `--remote-debugging-port`, and `ProductLauncher.launch` sees the flag, asks `@puppeteer/browsers` for pipes on fds 3 and 4, and speaks CDP over them.
3. **Chromium reads Puppeteer's commands from fd 3.** When the worker dies, by any signal, the kernel closes the worker's end, and Chromium shuts down on that end-of-file, its helper processes with it.
4. **Only the worker changes.** The MCP server (`mcp-servers/israeli-banks/src/index.ts`) and the fallback scripts (`scripts/fetch-hapoalim.ts`) pass no `args` and keep the library's default launch.
5. **The reap from #84 stays,** as the backstop for a browser too wedged to read its pipe. For a browser that has already exited it finds nothing (ESRCH).

Measured on 2026-11-14 with a local probe (not committed): Chrome for Testing 127.0.6533.88, `about:blank` only, launched with the options the scraper uses (`headless`, `args`, `timeout`). A process stood in for the worker, and the probe signalled only that process and the Chrome group it launched.

| Transport | Window | How the probe ended | Chrome's group (7 processes) |
|---|---|---|---|
| WebSocket (before) | headless | SIGKILL | all 7 still running after 5 s |
| pipe | headless | SIGKILL | gone after 90 ms |
| pipe | visible | SIGKILL | gone after 89 ms |
| pipe | headless | SIGTERM (Puppeteer's own handler) | gone after 93 ms, temp profile removed |
| pipe | visible | SIGTERM (Puppeteer's own handler) | gone after 94 ms, temp profile removed |
| pipe | headless and visible | `browser.close()` | closed normally |

Under the pipe, `browser.wsEndpoint()` returns an empty string. Nothing in the repo, the patch or the library calls it (checked 2026-11-14).

**Alternatives considered.**
- *Keep the WebSocket and rely on the reap alone.* The reap needs the report to arrive and the server to act on it. The pipe needs neither. Kept, but as the backstop.
- *Start Chromium in the worker's group (`detached: false`).* Rejected in [#84](0084-kill-the-browsers-own-process-group-when-the-sync-worker.md): it needs a patch on `@puppeteer/browsers`, and the group kill would still miss a worker that dies on its own.
- *Puppeteer's `pipe: true` launch option.* Same transport, but `israeli-bank-scrapers` builds the `puppeteer.launch` options itself and forwards `args`, not `pipe`, so it would need a patch hunk. puppeteer-core decides the transport from `args` anyway (`launchArgs.args.includes('--remote-debugging-pipe')`).
- *Give the MCP server and the fallback scripts the flag too.* Not done. They run in a terminal the owner watches, no server SIGKILLs them, and it would widen the canary. They can follow once the worker's canary passes.

**Consequences.**
- Every bank login the app runs now speaks CDP over a pipe instead of a WebSocket. CI cannot reach a bank, so it proves only the launch. `src/ci/worker-spawn.test.ts` runs the real worker, scraper and Puppeteer with a stand-in browser that reads fd 3 and exits on end-of-file, as Chrome does. It checks that the flag arrived and no port was requested, and that the stand-in and its helper end by themselves after a SIGKILL of the worker's group. A second stand-in that never reads its pipe still needs #84's kill. Only the owner's canary can confirm the scrapes: one account per browser provider, one month each.
- When upgrading `israeli-bank-scrapers` or Puppeteer, the stand-in test goes red if `options.args` stops reaching `puppeteer.launch` (the flag check) or the launcher stops giving the browser fd 3 (the stand-in then never records its start).
- A future use of `browser.wsEndpoint()`, or a `puppeteer.connect` to the worker's browser, needs a port again.
- A Chromium that dies as it starts now reads `Protocol error (Target.setDiscoverTargets): Target closed`, at once, instead of `Failed to launch the browser process!` followed by Chromium's own stderr (measured with an executable that exits 1). The pipe launch does not collect stderr. No classifier rule keys on either text, so such a failure still shows as an unclassified error, now with less detail.
- For a browser that reads its pipe, #84's remaining windows close: a report lost in the tick after the spawn, and a pid reused before the server's kill.
- Puppeteer's temporary profile directory (cookies included) is still left behind by a SIGKILLed worker, because only Puppeteer's handlers inside the worker remove it (measured: kept after SIGKILL, removed after SIGTERM). This decision does not change that.
- Written as 84 on top of PR #180. Renumbered to 85 after PR #179 merged as #83 and PR #180's reap became [#84](0084-kill-the-browsers-own-process-group-when-the-sync-worker.md).
