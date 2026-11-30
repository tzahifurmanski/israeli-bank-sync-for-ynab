# 78. Run the e2e suite on its own project root, and refuse a server that is not its own

- **Status:** Amended by [#129](0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md)
- **Date:** 2026-10-06
- **Area:** CI and process
- **Since then:** A third server, the demo launcher, makes its own root inside a parent named by the same helper (`E2E_DEMO_PARENT`), and `globalSetup` checks it as a demo server; its spec runs the real import unstubbed, because that server can reach only the stand-in YNAB ([#129](0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md)).

**Context.** The Playwright suite ran against the repository's own `config/` and `data/` directories (YNA-127).

- `realsync-fixtures.ts`, `dashboard.spec.ts` and `a11y.spec.ts` each backed up a real `config/accounts.json`, wrote a synthetic one in its place and restored it afterwards. Other specs seeded `data/sessions`.
- `finish-review.spec.ts` edited the real ledger, `data/sync-decisions.json`, protected only by a filter on one account id.
- `web/playwright.config.ts` has `reuseExistingServer: !CI`. Whatever already answers on the port is used as it is.

In CI none of this matters. On the owner's machine the live app runs from the main checkout on port 3141, so a local run touched live files, a crash between backup and restore left the real config replaced, and the suite could attach to the live app, with real credentials and the real budget behind it. The standing advice was "check the port, never run it locally", which left CI as the only place the suite could run.

**Decision.**
1. **The suite has its own project root.** `web/e2e/e2e-root.ts` names a directory under the OS temp dir, keyed by a hash of the checkout's path. Both web servers boot with `YNAB_SYNC_PROJECT_ROOT` pointing at it. Every spec and fixture reaches `config/accounts.json`, `data/sessions` and the ledger through that module only. All backup-and-restore code is gone.
2. **The path is deterministic**, because the Playwright config is evaluated again in every worker and the servers start before `globalSetup`. The config creates the root if missing; `globalSetup` then recreates it empty once per run. Nothing removes it at the end, so a failed run can be inspected.
3. **The suite refuses a server that is not its own.** Before any spec, `globalSetup` asks each base URL two read-only questions (`web/e2e/own-server-guard.ts`): does `/api/credentials/status` show the fake credential bundle, and does `/api/dashboard` echo a random budget name just written into the e2e root. If either fails it throws, naming the port. The first catches the live app. The second catches a leftover dev server that has fake credentials but reads the checkout's real files.
4. **The two ports come from one place** and can be moved: `E2E_PORT` and `E2E_REALSYNC_PORT`, defaulting to 3141 and 3142. With the live app running, a local run uses other ports and never contacts 3141.
5. **A structural test** (`src/ci/e2e-root-guard.test.ts`) fails when a file under `web/e2e` builds a path into the checkout's `config/` or `data/`, mentions a backup file, or when a `webServer` entry lacks the root.

**Alternatives considered.**
- Set `reuseExistingServer: false` everywhere. Rejected: a local run would then fail to start whenever the live app holds the port, with a less useful message than the guard's, and a developer who keeps a dev server running loses the faster loop.
- A root inside the repository, gitignored. Rejected: the temp dir needs no ignore rule and cannot be committed by mistake.
- Split "where the data is" from "where the code is" in `getProjectRoot`. Not needed: the only consumer that looks for code under the root is the worker spawn, and no spec lets the worker run. If a spec ever does, this is the change to make, not a symlink into the temp root.

**Consequences.**
- A local e2e run no longer reads or writes anything under the checkout's `config/` or `data/`.
- Before the guard runs, Playwright itself sends one GET to each server URL to see whether it is up. A reused live app therefore receives two read-only GETs and then the run stops. No request that changes anything can reach it.
- The guard can be defeated only by a server built to pass both checks while pointing at real files.
- One test in `host-guard.spec.ts` still names ports 3141 and 3142 directly. On other ports it has to be left out of a local run until it reads the configured ports.
- An import e2e must still stub `POST /api/sessions/:id/import`. The fake credential bundle cannot reach YNAB, but the rule keeps a spec honest about what it exercises.
