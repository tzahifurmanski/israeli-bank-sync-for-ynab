# 129. Demo mode runs the real app on invented data, behind one switch

- **Status:** Amended by [#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md), [#147](0147-the-app-syncs-six-providers-amex-first-class-any-other-is-a-config-error.md)
- **Date:** 2026-11-27
- **Area:** Product and architecture
- **Amends:** [#73](0073-test-the-sync-worker-as-a-real-process-through-a-loopback-only-ynab-override.md), [#78](0078-run-the-e2e-suite-on-its-own-project-root-and-refuse-a-server-that-is-not-its-own.md), [#125](0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md)
- **Since then:** The sync screen's footer and the import's success dialog speak about the demo, not 1Password and YNAB: the credentials gate shares the status route's `demo` flag with its children (`web/src/lib/demo-context.tsx`). The server no longer hands the worker its whole environment but an allow-list, which carries `YNAB_SYNC_DEMO` and `YNAB_SYNC_DEMO_YNAB_URL`; the `op` runner refuses in demo mode first, then bounds every call at 120 s ([#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md)). The demo has a sixth account, an Amex card on a login of its own, so one interactive provider; the sync screen says a real sync would open its browser window and that nothing opens in the demo ([#147](0147-the-app-syncs-six-providers-amex-first-class-any-other-is-a-config-error.md)).

**Context.** Trying the app needed a bank login, a YNAB budget and a 1Password note: a
stranger, or an agent, could not see it work at all. The pieces for a demo already existed but
were test-only and scattered: the fake credential bundle (`YNAB_SYNC_FAKE_CREDENTIALS`), the
worker's loopback YNAB override (`YNAB_SYNC_TEST_YNAB_BASE_URL`, [#73](0073-test-the-sync-worker-as-a-real-process-through-a-loopback-only-ynab-override.md)),
an in-memory YNAB in the scenario harness, and a second tiny one in the spawned-worker test. A
demo switch that could leak into a real run, or point a real run at a stand-in, would be worse
than no demo. Ticket YNA-189.

**Decision.**
1. **One command, the real code.** `npm run demo` (`scripts/demo.ts`, its lifecycle in
   `src/launcher/demo-launcher.ts`) runs the real server, routes, `/sync` runner, worker
   process, matcher, session writer, review screens and import route. Only the two outside
   systems are replaced: the bank scrapers by the demo bank (`src/demo/demo-bank.ts`, a
   `ScraperPort` at the worker's existing `makeScraperSelector` seam) and YNAB's API by a
   loopback stand-in (`src/demo/ynab-stand-in.ts`).
2. **One switch, one reader.** `YNAB_SYNC_DEMO=1`, set only by the launcher in the server's
   environment (the server hands its environment to the worker). `src/sync/demo-mode.ts` is the
   only reader, and only the exact value `1` turns it on. While it is on:
   - the project root must be a directory the launcher created for this run: under the OS
     temp directory, not the checkout or overlapping it, carrying the launcher's marker, and
     holding exactly the `config/accounts.json` it wrote (by hash). The server checks it on
     every `getProjectRoot()`, and the worker checks its cwd at start;
   - credentials are the demo's invented bundle; `op` is never run (`defaultExec` in
     `src/credentials/op-exec.ts` throws first);
   - YNAB is the stand-in: `YNAB_SYNC_DEMO_YNAB_URL` must be loopback and must be the address
     the launcher recorded in the root's marker, and it is honoured only with the demo token. A
     real token is refused before any request, and the stand-in answers only the demo token;
   - the worker builds its scrapers from the demo bank and imports the scraper library lazily,
     on the real path only, so Puppeteer is never loaded and no browser starts;
   - the launcher, the server and the worker each install `src/sync/demo-net-guard.ts` first:
     a TCP/TLS connection, DNS lookup or UDP datagram that would reach anything but this machine
     throws, judged on the address it resolves to (a caller's own `lookup` included); every
     network resolver (`dns.Resolver` and its promise form too) and `lookupService` are refused.
     A worker thread loads its own, unguarded `net`, so in the launcher and the worker, which
     run under tsx, a thread started from a file gets tsx's loader and
     `scripts/demo-thread-guard.ts` as `--import` preloads (`demoThreadPreload`): the same guard
     is in it before its first line, and its own threads are preloaded the same way. An `eval`
     thread, in which Node runs no preload, is refused, and the server (a production build that
     transforms nothing at run time) refuses every thread. This is what esbuild needs: tsx
     transforms a module only the demo path imports after the guard is in (on a transform cache
     a non-demo run left partly warm, as CI's earlier tests and an earlier `npm run app` do), and
     esbuild's synchronous API starts its service thread for it. The first version refused that
     thread and the demo worker died on its first sync; tsx's cache had hidden it locally, and
     the real-process demo tests now run with the cache off and on a partly warm cache of their
     own. Each process reports what it allowed and refused as it exits (a thread only when it
     refused something). The guard is a backstop inside those three processes, not a sandbox: a
     child process they start (the one-time `npm run build` on a first run, `ps`, the browser
     opener, the esbuild binary a transform runs, every transform with
     `ESBUILD_WORKER_THREADS=0`) runs without it, and neither a module reference nor a thread
     from before it was installed (esbuild's service thread for the very first transform on a
     cold cache, which runs esbuild's own code and that binary) is covered;
   - the server logs through the log writer ([#125](0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md)): `bootServer` runs the demo's boot step
     first and only then opens the log file, so a demo that fails a check says so on the
     terminal only and writes nothing into a root it did not prove is its own. The log file is
     then `<demo root>/data/logs/ynab-sync.log`, removed with the root. The server's guard
     report, written as the process exits, goes through the writer's new `logServerAtExit`
     (a synchronous print and append: `logServer`'s queued write never finishes in an exiting
     process). The launcher and the worker keep their direct, synchronous stderr report: they
     are not server code, and the server reads the worker's stderr into its log;
   - every page shows "Demo data — nothing here is real, nothing is sent anywhere", from a
     server component read per request, never a build-time constant.
   When the switch is off, `YNAB_SYNC_DEMO_YNAB_URL` is never read and no demo path is reached.
3. **A separate override, the same check.** The demo does not reuse the test-only
   `YNAB_SYNC_TEST_YNAB_BASE_URL`. That one stays test-only and worker-only, with its validator
   unchanged ([#73](0073-test-the-sync-worker-as-a-real-process-through-a-loopback-only-ynab-override.md)). The loopback
   check moved into `loopbackYnabBaseUrl` (`src/sync/ynab-base-url.ts`), which both use. The
   demo variable is read by `demo-mode.ts` alone, also reaches the web server's YNAB client,
   and carries two more conditions the test variable cannot: the demo token and the marker.
4. **The shared build.** The demo serves the app's own `web/.next`, the same production build
   with the real sync runner, so `NEXT_PUBLIC_REAL_SYNC` needs no second flavour. It builds only
   when there is no build. An existing build is always used: when it is stale the launcher says
   so in one line with the rebuild command, and `--build` rebuilds. `--build` is refused when
   port 3141 or 3151 answers as this app (a rebuild would pull the build out from under a
   running server); a server from this checkout on any other port cannot be detected, and the
   message says so. A build without demo support (the launcher looks for
   `DEMO_BUILD_SENTINEL` in `.next/server`) is refused rather than started, because an older
   server would ignore the switch and read the real 1Password note.
5. **The launcher.** It runs as `node --import tsx` ([#83](0083-run-the-launcher-as-node-with-tsx-s-loader-never-the-tsx-cli.md)),
   picks port 3151 (or a free one; never 3141), starts the stand-in, creates the root, starts
   `next start -H 127.0.0.1` with an allow-listed environment (no `YNAB_TOKEN_REF`, no test
   override, no `NODE_OPTIONS`), forwards SIGINT/SIGTERM, and on the server's exit waits for the
   workers it saw the server start (a cancelled worker still writes its timing report into the
   root), closes the stand-in, removes only the root it created, and exits with the server's
   code (130 after a Ctrl-C). It sees the workers with an asynchronous `ps` every second (it
   also serves the stand-in, which a synchronous one would stall), forgets a pid the latest
   listing no longer shows (a reused pid is never waited for), and lists once more at a
   forwarded signal before passing it on (at most 1 s). When the server stopped without a
   forwarded signal, a worker started after the last listing may have been missed, and
   `writeJsonAtomic` would make the root again for its last write; so may a worker that
   outlived the 15 s wait. In either case the launcher watches the root's path for 5 s and
   removes it again (`removeRecreatedDemoRoot`: the path it made
   itself, a demo root's name, a plain directory, never a symlink). A `next start` that cannot
   be spawned is reported, and the root removed, instead of crashing the launcher. `--keep` keeps the root, `--no-open` prints the address,
   `--root-parent` places the root (tests and agents) and is refused, before anything starts,
   unless it is inside the OS temp directory and outside the checkout (real paths compared).
6. **One YNAB model.** The scenario harness's in-memory YNAB moved to `src/demo/ynab-model.ts`;
   the scenarios import it unchanged, and the stand-in serves it over HTTP. An import mutates
   it, so a second sync matches every imported row by import id or the ledger.
7. **The data.** `src/demo/demo-dataset.ts`, all invented (the [#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)
   pseudonyms, cards 7101–7109, generic merchants in unrelated cities, amounts and references
   made up, dates relative to today): five accounts on three headless providers (a OneZero bank
   account on a reusable fake `idToken`, two Visa Cal cards on one login, two Max logins so the
   same-bank pause shows), and one bank row per thing review can show. Interactive providers are
   left out: their screen would promise a browser window. The config goes into the root through
   the app's own writers and is read by the normal loaders. Its two transfer targets resolve
   byte for byte through the worker's target index ([#126](0126-a-rule-s-target-account-name-matches-the-budget-after-whitespace-normalisation.md)),
   which `demo-dataset.test.ts` checks with `checkRuleTargets`.

**Alternatives considered.**
- *Reuse `YNAB_SYNC_TEST_YNAB_BASE_URL` for the demo.* Rejected: it is test-only by decision,
  read only by the worker, and widening it to the server, the switch and the marker would blur
  a rule that exists because the worker sends the YNAB token to that host.
- *A second build flavour or dist dir for the demo.* Measured: a `next build` with
  `NEXT_DIST_DIR=.next-demo` rewrote the tracked `web/tsconfig.json` and `web/next-env.d.ts`, so
  every demo would leave a stranger's tree dirty, and it costs a second full build. The shared
  build has the opposite risk (rebuilding under a running app), which the build rule above
  bounds: never rebuild implicitly, and refuse `--build` while this app answers.
- *A network guard loaded with `NODE_OPTIONS=--import`.* Rejected: the server would need a
  plain-JS file outside the type-checked tree and a widened server environment. Each process
  installs the typed guard itself instead; `next start`'s own boot before the hook runs is
  covered by `NEXT_TELEMETRY_DISABLED`, not by the guard.
- *A separate demo worker script.* Rejected: the server would need a second spawn path, and the
  demo would stop exercising the real worker.
- *Four accounts, as first sketched.* Three provider kinds and a visible same-bank pause need a
  second login to one headless bank, so the demo has five.

**Consequences.**
- Demo-mode guards and their tests: the switch, root and URL rules (`src/sync/demo-mode.test.ts`),
  the guard on fakes and in real processes (`src/sync/demo-net-guard*.test.ts`,
  `src/ci/demo-network.test.ts`, which also shows a demo worker never loads
  `israeli-bank-scrapers` or Puppeteer while the same recorder sees them load with demo mode
  off), `op` refused (`src/credentials/op-exec.test.ts`), the launcher's lifecycle in real
  processes (`src/ci/demo-launcher.test.ts`), the dataset through the real pipeline
  (`src/demo/demo-dataset.test.ts`), the flow through the real routes
  (`web/src/scenarios/demo.scenario.test.ts`), and the Playwright `chromium-demo` project.
- Every page now renders per request (the banner reads server state), which a local
  single-user app does not notice.
- The e2e suite gains a third server, the demo launcher itself, on a root parent of its own
  (`E2E_DEMO_PARENT`); `globalSetup` checks it as a demo server (`assertDemoServer`) instead
  of against the e2e root. The demo spec runs the real import unstubbed: that server has only
  the stand-in and the demo token ([#78](0078-run-the-e2e-suite-on-its-own-project-root-and-refuse-a-server-that-is-not-its-own.md)).
- `forwardSignalsAndExit` no longer explains a server's 130/143 after a forwarded signal as a
  failure ("port in use"), for the app launcher too; it still exits with that code, so
  `npm run app && next-thing` stops at a Ctrl-C.
- The stand-in does not create a transfer's mirror row and keeps import ids budget-wide (the
  model's documented gaps), and the sync screen's footer still says "Fetching securely via
  1Password" in a demo.
- A new outside call anywhere in the app must keep working under the guard in demo mode, or the
  demo shows the refusal; `src/ci/demo-network.test.ts` and the scenario are the places to
  extend.
