# Module map

One line per source module, grouped by directory. This is the reference half of
[ARCHITECTURE.md](../ARCHITECTURE.md): read that first for how the pieces fit together, and come
here to find where something lives.

`src/ci/docs-guards.test.ts` holds each table below equal to the source files of its directory.
Adding, renaming or deleting a module fails the test until its row is added, renamed or
removed, and a new directory fails until it has a section here or a named exclusion in the
test. The test cannot check that a description is right. If you change what a module does,
change its line.

**Reading the tables**

- **I/O** says what the module touches outside its own memory. "none" means pure: same input,
  same output, safe to import anywhere.
- **Browser** marks the modules that end up in the client bundle. Those must stay free of Node
  APIs. See [the layering rule](../ARCHITECTURE.md#9-code-map-and-layering).

## Sync core

### `src/sync/`

The shared logic. The worker, the web server and the browser all import from here.

| Module | What it does | I/O | Browser |
|---|---|---|---|
| `account-names.ts` | Resolving a rule's target-account name against the budget: the one normaliser (NFC, whitespace runs collapsed, trimmed), `indexAccounts`, `lookupTarget` (resolved, ambiguous or missing) and the close-names hint (DECISIONS #126) | none | no |
| `agent-proposal.ts` | What an AI agent proposed through the review MCP server and what it means (DECISIONS #131): field ownership (`agentOwnsPayee`, `agentOwnsMemo`, `agentOwnsCategory`, `agentOwnsAnyField`), `isTrustedSuggestion` (the one high-confidence rule behind auto-approval and "Needs review"), the characters an agent may not write (`hasUnsafeAgentText`) and the stale-tab 409 text (`STALE_ROW_MESSAGE`) | none | yes |
| `build-stamp.ts` | The web build's identity (DECISIONS #140): the stamp (a commit and a time, or a dev server), `makeBuildStamp`, `parseBuildStamp` (narrowed, safe to print), `isCommitId`, and the `DefinePlugin` definition of the `__YNAB_SYNC_BUILD_STAMP__` global. Imports nothing: `web/next.config.ts` loads it | none | no |
| `calendar.ts` | Calendar-day arithmetic and Israel wall-clock conversion: `israelYmd`, `israelDayStartMs`, `israelDayEndMs` | none | yes |
| `category-policy.ts` | The income-only and never-assignable category rule, and the read-time session sanitiser | none | yes |
| `category-propagation.ts` | Filling a picked or approved row's category into its sibling rows, and which selected rows a bulk "Set category" can set, in the review only | none | yes |
| `category-rules.ts` | Ordered category-convention rules and `findCategoryByName` | none | no |
| `category-rules-io.ts` | Reads the category rules from the live file (the example is never read): the schema check, then every rule compiled. The worker loads them through it, and the dashboard reads the file's state | files | no |
| `config-files.ts` | The one config validator (DECISIONS #122): reads a live `config/<kind>.json`, checks it against its committed schema (ajv, compiled once), and words what is wrong by file, path and fix, never by value. A missing file is a state; an unknown key is a warning; anything else is a `ConfigFileError`. Also the dashboard's per-file report | files | no |
| `dashboard-view.ts` | Dashboard view-model: joins account mappings with session summaries | none | yes |
| `demo-mode.ts` | The one reader of the demo switch (`YNAB_SYNC_DEMO`) and every guard on it: the demo credential bundle, the temporary-root check (`assertDemoRoot`), and the stand-in YNAB address, accepted only with the demo token (DECISIONS #129) | files (the root check) | no |
| `demo-net-guard.ts` | Demo mode's network guard: wraps `net`, `dns` and `dgram` so a demo process reaches nothing but this machine, starts a worker thread with the same guard preloaded (`demoThreadPreload`) or refuses it, and reports what it allowed and refused at exit (to stderr, or through the sink a process passes: the server's goes to the log writer) | patches Node's network modules | no |
| `error-codes.ts` | The error-code catalogue: each code a log record may carry, what it means, the usual cause and what to check (DECISIONS #170) | none | no |
| `failure-code.ts` | Which error code a failed account gets, from its type and the app's own message: the code the sync screen shows with its "what to do" line and the server logs (`accountFailureCode`, DECISIONS #180) | none | no |
| `import-id.ts` | YNAB import ids: the one written (`generateImportId`: provider, Israel day, identifier tail, milliunits), the assembly rule the restatement tier reuses (`buildImportId`), the amount an id encodes (`importIdAmount`), and every string that may already name a bank row, legacy forms included (`importIdCandidates`) | none | yes |
| `job-state.ts` | Reducer that folds worker events into a `JobState`, the job-level error (`job-error`) included | none | no |
| `log-events.ts` | The event catalogue: every event the log may hold, its level and the attributes it may carry; an undeclared attribute is dropped (DECISIONS #170) | none | no |
| `log-file.ts` | The one writer of `data/logs/events.jsonl`: `logEvent` (and `logWorkerOutput` for a line of a worker's stderr, `workerRecordLine` for how the worker prints a record there) prints text and appends one JSON record, redacted at the queue and the write, repeats counted, lost records reported, rotated 10 × 5 MB, owner-only, no symbolic links, never throwing, the queue written at exit; `logEventAtExit` for an exit listener; `logAsWorker` makes `logEvent` print a worker's records instead; only a process that configured it (the server) writes, and `activeLogFile` says whether it does (DECISIONS #125, #170) | files, in a configured process | no |
| `log-path.ts` | Where the log file is, relative to the project root, for the server and the screens | none | yes |
| `log-reader.ts` | Reads the log back across its rotated files, counting lines that are not records, and finds how the last server run ended (`lastServerRun`) | files | no |
| `log-record.ts` | One record: what a caught value becomes (`describeThrown`), what is redacted, cut and dropped (`sealRecord`), which strings are machine ids, a line read back (`parseLogRecord`) and a record as text (`formatRecord`) | none | no |
| `logs-command.ts` | `npm run logs`: finds records by failure, trace, job, session or server run and joins them with the timing reports and a session's counts; prints no row | files | no |
| `match-criteria.ts` | What the match tiers compare: the day windows (`MATCH_LOOKBACK_DAYS`, `SCHEDULE_MATCH_DRIFT_DAYS`, `HISTORY_LOOKBACK_DAYS`), what a pending YNAB row is, a bank row's ledger key (`providerKey`), whether the user ignored a bank row (`isIgnoredBankRow`), and the pairwise date+amount tests | none | yes |
| `match-tiers.ts` | One function per match tier (import id, ledger, cleared and pending date+amount, restatement repair, legacy id, transfer placeholder, pending payee, fuzzy payee, schedule-merged): each reads one bank row and the run's state and returns the YNAB row it claims, or nothing; none writes the claimed set | none | yes |
| `match-transactions.ts` | `matchTransactions`: the order of the tiers (two passes, in one screen), the indexes it builds, and the reservation of every exact import id before any tier runs (DECISIONS #70); it alone places a claim | none | yes |
| `matcher.ts` | A re-export of the modules that hold the matching, import-id, payee, payload and approval code, so existing importers keep their path; it holds no code of its own (DECISIONS #133) | none | yes |
| `milliunits.ts` | Currency units to YNAB milliunits and back, half away from zero (`toMilliunits`, `fromMilliunits`) | none | yes |
| `notifications.ts` | Pure notification model and text builders (`collectSyncNotifications`, `providerLabel`, `formatProviderNames`): counts and provider names only (DECISIONS #125) | none | yes |
| `money-format.ts` | The one module that makes an amount's text (DECISIONS #136): `formatAmount` (signed display text, its magnitude, sign and tone: `−₪1,234.50`), `formatShekels` (size only: `₪412.36`), `formatAmountForInput` (the amount box's `-1234.50`), `parseAmountText` (typed or pasted text back to milliunits) and `roundToAgora`, all from milliunits with exact whole-agora arithmetic, half away from zero | none | yes |
| `onezero-client-pem.ts` | The app's side of OneZero's client certificate file: the path pin (re-exported from the israeli-banks workspace), a load that registers the key with `redact()`, `isOneZeroClientCertError` (DECISIONS #119), and the check for a file open to other users, by its mode only (DECISIONS #130) | files, at a OneZero call only | no |
| `onezero-mtls-fetch.ts` | HTTPS POST that presents the OneZero client certificate, loaded from the user's PEM file before any socket opens | network | no |
| `onezero-otp.ts` | The OneZero one-time-code request and verify calls, the exchange for the long-lived `idToken`, `isOneZeroIdToken` and `oneZeroIdTokenIssuedAt` | network | no |
| `payee-aliases.ts` | Learned payee aliases: lookup, upsert, a load that only looks, and an update of the live file | files | no |
| `payee-history.ts` | What YNAB history says about a payee: its usual category overall and per direction (`buildPayeeCategoryMap`, `findPayeeCategory`, sign-aware) and its usual split shape (`buildSplitShapeMap`, `findSplitShape`); transfer-shaped rows are never learned | none | yes |
| `payee-names.ts` | Payee names: normalisation, the substring match and its minimum length (`payeeNamesMatch`, `findMatchingPayee`), and the transfer-payee label's parser and one producer (`isTransferPayeeName`, `transferPayeeLabel`) | none | yes |
| `preferences.ts` | Load and save per-user review preferences (`detailsInMemo`, off by default) | files | no |
| `product.ts` | The product display name and tagline (`PRODUCT_NAME`, `PRODUCT_TAGLINE`): the one place a user-visible string in code takes the name from; `src/ci/product-name.test.ts` enforces it | none | yes |
| `provider-balance.ts` | What a provider's reported balance means: its basis per provider (`BALANCE_BASIS`), and `providerBalance`, the balance in milliunits (or none) with its Israel date | none | no |
| `provider-rules.ts` | Provider-rules classifier, transfer-target resolver, and the rules loader (the schema check through `config-files.ts`, then every rule compiled) | files, in the loader only | no |
| `provider-bills.ts` | A card's bills and off-cycle debits as the scraper reports them, parsed: `parseBills` and `parseOffCycleDebits` give Israel dates (`parseProviderDate`) and shekel sums, and drop an entry that does not parse | none | no |
| `provider-transaction.ts` | A scraper's raw row as a `ProviderTransaction`: its Israel calendar date (`parseProviderDate`) and the normalised shape (`normalizeProviderTransaction`, with a bill-basis card's `billingDate` only when asked) | none | yes |
| `reconcile-bill.ts` | Which of a card's bills a balance check compares (decision 0163): `evaluateBills` takes the upcoming and the last charged bill, newest first, skips one with a foreign-currency part, sums YNAB's rows up to each (reconciled rows, cleared rows the strong tiers put on that bill or an earlier one, cleared transfers within `BILL_PAYMENT_DAYS` of an earlier payment date, cleared rows before the window) and picks the first that matches exactly, with the cleared ids that would lock | none | no |
| `reconcile-check.ts` | The reconciliation check, pure: `buildReconcileCheck` (the exact-match row diff between a fetched window and the account in YNAB, with its edge margin) and `reconcileState` (not checked, stale, waiting for review, no balance, matches, mismatch or reconciled, from a stored check, the reconcile record and the live cleared balance; a bill check compares its bill with the rows up to it and never the live balance, and once compared again is reconciled only while it agrees with the recorded bill, `agreesWithBill`); `syncedCheck` is the bank's half a sync saves, compared with YNAB later by `rematchCheck`; a bill-basis check stores the bill `evaluateBills` chose (schema 2); `upgradeReconcileCheck` reads a version 1 bank or Max file with empty bill fields and refuses any other; `isReconcileCheck` refuses another schema version | none | yes |
| `reconcile-commit.ts` | The pure rules of a reconcile commit (DECISIONS #157): `planReconcile` (the exact gate: the provider balance, YNAB's cleared balance and the row sum must agree, then which `cleared` ids to reconcile), `planClearedChange` (which ids may be marked uncleared or cleared) and `chunk` | none | yes |
| `reconcile-check-io.ts` | File I/O for the reconciliation check results: `writeReconcileCheck` and `readReconcileCheck` under `data/reconcile/checks/<ynabAccountId>.json`, the reconcile record (`writeReconcileRecord`, `readReconcileRecord` under `data/reconcile/reconciled/`) and `checkWindowStart`, the first day a check fetches. A file that is there and cannot be used reads as none, and is logged | files | no |
| `redact.ts` | Secret redaction, and the per-process registry of secret values (on `globalThis`, shared by every bundled copy) | none, holds process state | no |
| `review-merge.ts` | Merging several sessions into one review: `gid`, filter, sort, un-ignore; and `getSessionView`, the same filter and sort on one session's rows (the single-session screen) | none | yes |
| `review-notices.ts` | The words of the review notices (DECISIONS #134): what an import or a close said about the ledger or the learned aliases (a capture that failed, a file kept aside), in parts with the paths as code | none | yes |
| `review-table-view.ts` | Review cell formatting (dates, the confidence meter, the import and read-only notes) and the category chip logic; an amount's text is `money-format.ts`'s | none | yes |
| `row-approval.ts` | When a review row is approvable (`rowIsApprovable`, `isAutoApprovable`, `expectedTotalMilliunits`) and the row-patch transforms, in their one composition (`composeRowUpdate`: `healStaleTransferPayee`, then `withApprovalDemotion`) | none | yes |
| `rule-target-check.ts` | The pure half of `scripts/check-provider-rule-targets.ts`: how each transfer target meets the budget's accounts, and the lines it prints (names and rule locations only) | none | no |
| `rule-pattern.ts` | The fail-loud regex compiler both rule engines use; its errors name the rule's place, never the pattern | none | no |
| `run-account-check.ts` | The body of a check job (`runCheckBody`): per account, the provider's balance and rows against the same YNAB account, one stored `ReconcileCheck`; one window start per login so shared sign-ins hold; writes nothing to YNAB and no session | injected | no |
| `run-account-sync.ts` | The pipeline for one account, from fetch to session file | injected | no |
| `session-card-view.ts` | Provider tile and session badge | none | yes |
| `session-retention.ts` | The opt-in retention rule for finished sessions (which may go, and after how many days), judged by file name, and `YNAB_SYNC_SESSION_RETENTION_DAYS` (DECISIONS #125) | none | no |
| `session-writer.ts` | Payee and category resolution, `createSyncSession`, and session read, write, list and remove; the directory read with file names and its signature for retention; the session schema version is written, and a newer one refused (DECISIONS #125) | files | no |
| `splits.ts` | Split detection, validation, suggestion and conversion | none | yes |
| `sync-check-capture.ts` | The bank's half of a balance check, kept while a sync fetches (`captureForCheck`): the sync gets exactly the rows a plain fetch gives it, a card's last window is fetched with every row kept and the same dates, and `check()` is the uncompared check (`syncedCheck`) of what was fetched | injected | no |
| `sync-cli-core.ts` | Worker orchestrator: `runSyncJob` (routes a sync, or a `check` job to `run-account-check.ts`), the shared lane loop `runInLanes`, `pickAccount`, fetch windows, job-spec parsing, and the one repeat of a failed Visa Cal sign-in (`fetchWindowWithRetry`, DECISIONS #96, #106) | injected | no |
| `sync-decisions.ts` | Ledger types and the pure folds and lookups over them | none | yes |
| `step-log.ts` | The worker's steps in the log: watches the timing recorder's spans and logs each as it opens and ends, in its own span of the job's trace, with an account's id and never its name (DECISIONS #173) | none | no |
| `store-file.ts` | The two doors to a one-document store file: look (never throws, never touches it) and update (load, change, write). A write keeps what was on disk first: an unusable file is moved aside, a partly usable one copied (and the caller is told where, `KeptCopy`), and the day's first write takes a snapshot | files | no |
| `sync-decisions-io.ts` | The ledger file: a load that only looks, and an update. Decides which documents are a usable ledger | files | no |
| `sync-events.ts` | The wire contract between worker and server (`SyncEvent`, `WorkerChildReport`, `JobSpec`, `JobState` with its job-level error, `jobErrorEvent`) and scraper-error classification (never `config`, which only the app's own producers set), and the sign-in retry rule (`shouldRetrySignIn`: a rejected Cal password or a Cal dashboard that never loaded) | none | yes |
| `sync-plan.ts` | Sync-screen plan view-model | none | yes |
| `sync-providers.ts` | The providers the app syncs, the one list (`SYNC_PROVIDERS`, `isSyncProvider`; DECISIONS #147): the accounts schema's enum, the worker's sign-in check, the dashboard keys and the bank-failure issue form are held equal to it. The web code imports only its type | none | no |
| `sync-timings.ts` | Sync timings: the span recorder the worker times each step with, a login split by the scraper's progress events, the per-run summary, the baseline (median of runs), run comparison and their text, `formatElapsed` for the sync screen, and each login's last outcome (`lastLoginOutcomes`) | none | yes |
| `sync-timings-io.ts` | The timing reports on disk (`data/sync-timings/`): save one per run and keep the newest 100, read a run or the baseline back, the worker's `recordRunTimings` and `loadLoginOutcomes` (the retry guard's history), and the `sync-timings` command | files | no |
| `sync-windows.ts` | Fetch-window splitter, the lookback start it splits from (both on Israel's today), the per-provider month caps, and the fallback fetch CLI's start bound | none, clock defaults to now | yes |
| `trace-context.ts` | The current trace, held across awaits in an `AsyncLocalStorage` (`runWithTrace`, `currentTrace`), and its W3C `traceparent` form; a malformed header starts a new trace (DECISIONS #170) | process-wide state | no |
| `types.ts` | Shared types, status constants, `isSessionDone` | none | yes |
| `waiting-session.ts` | The one rule for which session waits per account (latest of any status, if not done), shared by the dashboard, the sync plan, `/review` and `GET /api/sessions?waiting=1` (`waitingSessions`: every account's); live waiting-row counts | none | yes |
| `worker-command.ts` | The one command line that starts the sync worker (`node --import` with tsx's loader, never the `tsx` CLI), shared by the server and the real-process tests | none | no |
| `worker-env.ts` | The worker's environment: an allow-list of what the worker, Node and the browser need, never the server's whole environment, and no name that looks like a secret (DECISIONS #130) | none | no |
| `worker-lifecycle.ts` | The worker's signal, parent-death and exit guards, and the report of every child process it spawns (DECISIONS #84) | process, timers and Node's `child_process` channel, injected | no |
| `write-json-atomic.ts` | Atomic JSON write: temp file at mode 0600, then rename | files | no |
| `ynab-base-url.ts` | The one loopback check for a YNAB base-URL override: the worker's test-only one, and demo mode's stand-in (through `demo-mode.ts`) | none | yes |
| `ynab-call-log.ts` | `ynabCallLogger`: each request the YNAB client reports (`onCall`) as a record of the log, for the server and the worker alike (DECISIONS #173) | none | no |
| `ynab-map.ts` | Maps raw YNAB API shapes to the sync types | none | no |
| `ynab-payloads.ts` | The create and update bodies sent to YNAB (`toYnabTransactions`, `toYnabUpdateTransactions`, the transfer variants), the one bank-truth rule (`writesBankTruth`), the memo rule (`nonBlank`), and the strip of unassignable category ids | none | yes |

Test fixtures shared by every suite live in `src/sync/test-support/`.

### `src/credentials/`

1Password access. `op-exec.ts` is the only file here that imports `node:child_process`.

| Module | What it does | I/O |
|---|---|---|
| `credential-load.ts` | Loads every credential the app uses: `config/accounts.json`, the plan, one `op inject`, the token item laid over the OneZero logins; words each failure by login and field; reads once more without the token item when only that is missing (DECISIONS #175) | `op`, `config/` |
| `credential-plan.ts` | Which 1Password fields the app reads at start: `config/accounts.json`'s accounts and `logins` in, one `op://` reference per field out; a mistake in `logins` is refused (DECISIONS #175) | none |
| `credential-store.ts` | Guards a loaded `CredentialBundle` against being printed, and collects its secret values for `redact()` | none |
| `op-exec.ts` | The `op` runner: argv array, optional stdin, message-only errors, every call bounded at 120 s and SIGKILLed at the bound (`OpTimeoutError`, DECISIONS #130), refused before any spawn in demo mode (DECISIONS #129); test seams for the bound and the process runner | `op` |
| `op-inject.ts` | Many fields in one `op inject`: references on standard input, each value taken exactly from between two marker lines (DECISIONS #175) | `op` |
| `op-item-field.ts` | Sets one field on an existing item, with the value sent on stdin | `op` |
| `op-location.ts` | Resolves the app's vault and the token item's name from options, environment and defaults; builds and parses an `op://` reference, checking its names | environment |
| `op-list.ts` | Lists a vault's items by title and ID in one `op item list`: no field is read, and a listing's other metadata is dropped | `op` |
| `op-token-item.ts` | Reads and writes the token item (`<item>-tokens`): the OneZero token and phone the app saves, the one 1Password item it writes; creates it or edits its one field in place, values on stdin (DECISIONS #162) | `op` |
| `types.ts` | `CredentialBundle`, `BankCredentialEntry` and the error classes | none |

### `src/launcher/`

The testable parts of `npm run app`, `npm run demo` and `npm run doctor`. All pure except the
file scan, the git call, the install check, the attach step, the signal forwarding, the demo
lifecycle and the doctor's effects.

| Module | What it does | I/O |
|---|---|---|
| `args.ts` | Parses the launcher's arguments | none |
| `build-freshness.ts` | The web build both launchers start: the build command and `WATCHED_PATHS`, the one list of what makes it stale (the sources, the lockfile and npm's record of the install, `patches/`, `.nvmrc`), also the git pathspecs of the out-of-date check | none |
| `decide.ts` | Decides whether the web build is stale | none |
| `demo-args.ts` | Parses `npm run demo`'s arguments; the demo's port (3151), never the app's | none |
| `demo-launcher.ts` | The demo's lifecycle: build rule, port, stand-in YNAB, temporary root, server, readiness, and the shutdown that waits for the server's workers (an asynchronous `ps`, and once more at a forwarded signal) before it removes the root, then removes it again if a worker it missed made it again (DECISIONS #129) | injected; starts the stand-in and writes the root |
| `demo-plan.ts` | The demo's pure decisions: when to build, the server's allow-listed environment, the server's process tree | none |
| `doctor.ts` | `npm run doctor`'s runner: the check and result types, the arguments (`--no-op`), one line per check (ok, warning or problem, with the fix), a check's notice before it runs, the tally and the exit code; a check that throws is a problem naming only the error's type (DECISIONS #149) | none |
| `doctor-checks.ts` | The doctor's verdicts from facts: Node against `engines`, the install and its patches (the launcher's fixes), each config file as `reportConfigFile` judged it, the OneZero certificate (the loader's reason, the mode sentence), the port's state, and the build against the checkout (DECISIONS #149) | none (the certificate loader is injected) |
| `doctor-chrome.ts` | The doctor's Chrome check: launches the pinned Chrome the worker's way (headless, `WORKER_BROWSER_ARGS`) through the Puppeteer the scraper library resolves in this checkout, closes it, and tells not installed (`isChromeNotInstalled`) from installed but not starting (DECISIONS #149) | starts Chrome |
| `doctor-deps.ts` | The doctor's real effects (the launcher's probe and install check, the config reader, the OneZero loader and mode check, the Chrome launch, `defaultExec`) and the list of checks over them, the 1Password one last (DECISIONS #149) | files, loopback probe, Chrome, `op` |
| `doctor-op.ts` | The doctor's 1Password check: is every item the app reads at start where `config/accounts.json` says, and does every login item have the fields `planCredentialSources` asks for; one `op item list` per vault and one `op item get` per login through the bounded runner, matched by title/ID and case-insensitive field label/ID (dropping every `value` on parse); prints the configuration's own names only, never op's output; a notice before it runs, skipped by `--no-op`, refused in demo mode (DECISIONS #149, #175, #181) | none (the `op` runner is injected) |
| `forward-signals.ts` | Passes Ctrl-C and SIGTERM on to the server, and exits with the server's code once it has exited (no explanation of a 130/143 that answers a forwarded signal); a server that could not be spawned is reported and exits 1 | signals, process exit |
| `fs-scan.ts` | Finds the newest source file time, the build's time, and whether the build carries a string (the demo's build check) | files |
| `git-head.ts` | The commit a checkout is at, for the build stamp and the launcher: one bounded `git rev-parse` (argv only, no `GIT_` variables), null without git, without a commit, or when the checkout is not the top of its own repository; and `pathsChangedBetween`, whether a watched path differs between two commits (null when git cannot tell). Imports only Node's modules: `web/next.config.ts` loads it (DECISIONS #140) | runs git |
| `install-state.ts` | Whether `node_modules` is what the checkout asks for: `package-lock.json` against npm's `node_modules/.package-lock.json`, each patch's added lines against its files, and Node against `engines.node` (DECISIONS #140) | files |
| `next-env.ts` | The one Next telemetry-off variable and the helper that adds it to a build or start environment | none |
| `open-browser.ts` | Opens the browser at an address (`open` on macOS, `xdg-open` on Linux, none elsewhere) with an injected runner, or prints the address | none (injected) |
| `probe.ts` | Classifies what is listening on the port, and the server's exit | none |
| `running-app.ts` | `npm run app`'s first step: probe the port, and when this app answers, compare its build stamp with the checkout, print the out-of-date notice and the restart line, and open the browser (DECISIONS #140) | network (loopback), injected |
| `service.ts` | The macOS login service, the pure part: the launchd agent file, the server command it ends in (loopback) and `npm run service`'s arguments (DECISIONS #182) | none |
| `service-command.ts` | `install` (show the file, ask, write it, link `node` and `op` into the checkout), `uninstall` and `status` | writes the agent file and, under the git-ignored data folder, its links; `launchctl` injected |
| `service-run.ts` | What the agent runs: leave a held port alone, never build, empty a large output file, start the server | reads files, truncates the service's output file |
| `server-args.ts` | The arguments the launcher starts the server with: the port, and the loopback interface only | none |
| `update-notice.ts` | The launcher's version messages: `judgeRunningApp` (no stamp, another commit that changed a watched path, files changed since a build without a commit, dev), the restart command, the install lines, the failed-build hint and the Node warning (DECISIONS #140) | none |

### `src/demo/`

Demo mode's stand-ins for the two outside systems, and its invented data (DECISIONS #129). Read
only by the demo launcher, the worker in demo mode, and tests.

| Module | What it does | I/O |
|---|---|---|
| `demo-bank.ts` | The demo bank: a `ScraperPort` that answers each demo login from the dataset, with real progress events and short sign-in times. No scraper library, no browser | none (injected sleep) |
| `demo-dataset.ts` | THE demo data, all invented: accounts, categories, payees, YNAB history and pending rows, each card's bank rows, and the live config files | none |
| `demo-root.ts` | Checks the root's parent (inside the OS temp directory, outside the checkout), creates the temporary project root (layout, config through the app's writers, the marker), and removes only a root it made, again if a late write made it again | files |
| `demo-ynab.ts` | The demo budget built into the YNAB model, dated from today | none |
| `ynab-model.ts` | An in-memory model of the YNAB API with the behaviours the app depends on, shared by the scenario suite and the stand-in | none |
| `ynab-stand-in.ts` | The stand-in YNAB: the model over HTTP on 127.0.0.1, exactly the endpoints the app calls, demo token only | network (loopback listen) |

### `src/ynab/`

| Module | What it does |
|---|---|
| `types.ts` | YNAB API types |
| `ynab-client.ts` | `YnabClient`: the YNAB HTTP client, with a 30 second timeout and one retry on a 429; reads the token with its own bounded `op read` when none is given. The web app (as `@ynab-client`), the worker, the demo and the scripts use it |

`src/ynab/test-support/fake-response.ts` builds real `Response` objects for the client's tests.

`src/ci/` holds test-only code: the workflow guards, the docs guards, the pure half of the coverage drift check, the local git guard's logic (`git-guard.ts`), the pure half of the accepted-advisory check (`audit-accepted.ts`), the reader of quiet failures (`silent-failures.ts`), the reader of the decision records (`decision-records.ts`) and the changelog entries' format and release (`changelog-entries.ts`).

## Entry points

### `scripts/`

Run with `npx tsx`. Only the first three are part of the app. No suite measures coverage here.

| Script | What it does | Touches |
|---|---|---|
| `app.ts` | The launcher behind `npm run app`: warn about an old Node, probe the port (and say when the app already running is out of date, DECISIONS #140), say when `node_modules` is behind, build if stale, start the server, open the browser. Run as `node --import tsx`, never under the `tsx` CLI (DECISIONS #83) | starts processes |
| `service.ts` | `npm run service -- install \| uninstall \| status` (logic in `src/launcher/service-command.ts`; DECISIONS #182). A one-shot `tsx` script | runs `launchctl`, probes 3141 |
| `service-start.ts` | What the login agent runs, as `node --import tsx` (logic in `src/launcher/service-run.ts`) | starts the server |
| `demo.ts` | The launcher behind `npm run demo`: the real effects for `src/launcher/demo-launcher.ts` (the shared build, `next start` on 127.0.0.1, `ps`, the browser). Same `node --import tsx` rule (DECISIONS #129) | starts processes, a loopback stand-in |
| `demo-thread-guard.ts` | Preloaded into a worker thread a demo launcher or worker starts: installs the network guard in the thread before its first line (DECISIONS #129) | patches the thread's network modules |
| `demo-screenshots.ts` | Regenerates the README's screenshots: drives an already running demo (it refuses any server that is not one) with Playwright at 1440x900, device scale 2, light theme, and writes `docs/images/demo-*.png`, palette-quantised through `sharp` when it is installed. Stops at the import dialog. Starts nothing; run as `node --import tsx`. `src/ci/readme-assets.test.ts` holds the README's images to a size cap | a running demo on loopback, files under `docs/images/` |
| `demo-recording.ts` | Records the README's GIF (`docs/images/demo.gif`, DECISIONS #144): drives a fresh running demo at 1280x850 from the dashboard through Sync all, review and the import to the calm dashboard, films each step with a drawn cursor, and joins the frames into one looping GIF through `sharp`. It imports to the demo's stand-in, so it uses the demo up. `--frames <dir>` also writes each frame. Starts nothing; run as `node --import tsx` | a running demo on loopback, `docs/images/demo.gif` |
| `demo-browser.ts` | What the two capture scripts share: the `--port`/`--out` parser that refuses 3141, the demo-server check, the banner check, the browser launch (`DEMO_SCREENSHOTS_CHROMIUM` names another Chromium or Chrome; nothing is downloaded) and the optional `sharp` loader | nothing by itself |
| `sync-cli.ts` | The sync worker the server spawns. The only place the scrapers and their browser are loaded, and the only creator of session files | banks, YNAB reads, session files |
| `sync-timings.ts` | Reads the sync timing reports: `list`, `show`, `baseline` (median of runs), `compare` against the baseline (logic in `src/sync/sync-timings-io.ts`) | files under `data/sync-timings/` |
| `logs.ts` | `npm run logs`: reads the app's log back, by failure, trace, job, session or server run (logic in `src/sync/logs-command.ts`; DECISIONS #170) | files under `data/`, read only |
| `doctor.ts` | `npm run doctor`: what a first real sync needs, one line per check, exit 1 on a problem (logic in `src/launcher/doctor*.ts`; DECISIONS #149, #181). A one-shot `tsx` script; `--no-op` skips the 1Password check | reads files, probes 3141, starts Chrome briefly, `op item list` per vault and `op item get` per login |
| `fetch-hapoalim.ts` | Fallback: Hapoalim fetch in a visible browser, outside the app | bank, one file under `data/` |
| `onezero-get-token.ts` | Fallback: obtains a OneZero long-term token from the terminal | OneZero API, `op` write |
| `git-guard.ts` | The entry point of the opt-in local git hooks (`.githooks/pre-push`, `.githooks/commit-msg`): refuses a push to `main`, scans outgoing commits and messages with gitleaks and the private denylist (logic in `src/ci/git-guard.ts`; DECISIONS #113) | git, gitleaks (reads) |
| `audit-accepted.ts` | Maintainer's hand check, never CI: runs `npm audit --json` and compares it with the advisories accepted in DECISIONS #120 (logic in `src/ci/audit-accepted.ts`); exit 1 on a new high or critical one | `npm audit` (registry), one JSON file |
| `check-coverage-drift.ts` | CI step: fails when a suite's coverage thresholds are more than 2 points below what it measures (logic in `src/ci/coverage-drift.ts`) | coverage summaries, the four configs |
| `changelog.ts` | `npm run changelog`: prints what changed since the last release, from `changelog.d/`; with `--release <version>` it moves those entries into `CHANGELOG.md` (logic in `src/ci/changelog-entries.ts`; DECISIONS #1122) | `CHANGELOG.md` and `changelog.d/`, on a release |
| `decisions.ts` | `npm run decisions`: prints the index of the decision records from their headers (logic in `src/ci/decision-records.ts`; DECISIONS #1122) | none |
| `check-provider-rule-targets.ts` | Read-only preflight: reports whether each provider-rule transfer target resolves against the open YNAB accounts (`--run`; exit 1 on a missing or ambiguous target) | YNAB read, `op` |
| `probe-onezero-login.ts` | Investigation probe: one login with the stored token (`--run`), or one phone call then two `/sessions/token` mints from one `idToken` (`--otp`). Prints no values | OneZero API |
| `probe-payee-map.ts` | Read-only probe of YNAB payee history | YNAB reads |

## Web app

### `web/src/lib/`

Server-side modules behind the API routes, plus a few client-safe contracts.

| Module | What it does | Runs on |
|---|---|---|
| `accounts-config.ts` | Loads `config/accounts.json` for the dashboard (with the file's state) and for a sync, through the shared validator. A missing or invalid file is an empty config, never the example and never a partial read | server |
| `accounts-store.ts` | Parses and applies `POST /api/accounts` mutations to `config/accounts.json` under the process-wide lock, refusing while a job runs, validating with `config/accounts.schema.json`, and writing atomically (DECISIONS #1082) | server |
| `client-error-limit.ts` | How many error reports the server takes a minute | server |
| `client-error-report.ts` | What a page may say about an error, never its message, and the one check of it (DECISIONS #172) | both |
| `config-status.ts` | The state of the optional live files (provider rules, category rules, payee aliases) for the dashboard's notice, judged as the worker judges them | server |
| `demo-context.tsx` | `DemoModeProvider` and `useDemoMode()`: whether this server is a demo, for client wording. The credentials gate provides it from the status route's `demo` flag; outside a provider it is false | client |
| `app-build.ts` | `serverBuildStamp()`: the build stamp `web/next.config.ts` inlined into the server, for the status route's `build` (DECISIONS #140) | server |
| `api-errors.ts` | `ApiError`, `parseJsonBody`, `parseJsonObjectBody`, and `errorResponse`, the one catch-all mapper for routes, and `refusal`, a failure a route words itself. Both leave the cause with the answer (`failureOf`) for `observed-route.ts` to record | server |
| `api-fetch.ts` | `apiFetch`: a page's one way to call the app, with a trace of its own; `failureText` words a failed answer with its reference (DECISIONS #172) | browser |
| `balance-check-plan.ts` | `planBalanceCheck`: which accounts have no current balance, from a check or a sync, so the dashboard signs in only for those, and which a check can be offered for at all; and `checkedAtLabel`, the check's time in words (DECISIONS #168, #178) | browser |
| `browser-errors.ts` | `reportBrowserError`: sends an error in the page to the server once, and resolves with its reference (DECISIONS #172) | browser |
| `budget-id.ts` | `getBudgetId()`: the one reader of `YNAB_BUDGET_ID` (trimmed; blank or unset is `last-used`), and `isBudgetIdConfigured()` | server |
| `category-rules-store.ts` | Writes exact-payee category rules to `config/category-rules.json`, under a lock | server |
| `credentials.ts` | The in-memory credential bundle: load once, status projection, write-back, `dirty` state. In demo mode, the demo's invented bundle and never `op` | server |
| `demo-boot.ts` | Demo mode's boot step, run first by `server-boot.ts`: the network guard, then the root and stand-in checks; a failure stops the server before the log file is opened (DECISIONS #129) | server |
| `env.ts` | `envInt`: a bounded integer from the environment, with a fallback and a warning | server |
| `greeting.ts` | The dashboard's greeting for an hour of the day (morning from 05:00, afternoon from 12:00, evening from 18:00) and the neutral text the server renders | both |
| `host-guard.ts` | The request checks that need no route: is the `Host` a loopback name, does the browser say the request came from another site, and is it a top-level page navigation. Also the two 403 texts | both, and the proxy |
| `import-readiness.ts` | Splits approved rows into ready and not ready, so the footer and the dialog agree on "Import N" | browser |
| `observed-route.ts` | `observeRoute`: runs a route handler in the page's trace and writes one record for each write and each failed request (DECISIONS #172) | server |
| `onezero-client-cert.ts` | `prepareOneZeroClientCert`: pins the OneZero certificate file to the project root and loads it, before the two code routes call OneZero and before a sync job takes a OneZero token (DECISIONS #119) | server |
| `login-source.ts` | Plans the logins of `config/accounts.json` and says whether a loaded login still reads from where the file says, which ties a OneZero sign-in to the login it began with (DECISIONS #1082) | server |
| `onezero-credentials.ts` | Finds the OneZero mapping and its credential item for the two code routes | server |
| `onezero-otp-failure.ts` | The text a OneZero OTP route shows when the identity API fails: a fixed string per error kind, never the error's own message, which goes to the log as the cause; and the setup text for a certificate file that cannot be used | server |
| `onezero-otp-api.ts` | The typed request and response contract for the OneZero code routes | both |
| `onezero-otp-flows.ts` | In-memory store of the one pending code request, with expiry, attempt cap and throttle | server |
| `onezero-token-freshness.ts` | Decides whether a OneZero sync may log in: a stored `idToken` always, a single-use OTP token once | server |
| `origin-guard.ts` | `requireSameOrigin`, the first statement of every route handler, GET included; it logs a refusal | server |
| `payee-aliases-store.ts` | Writes learned aliases to the live alias file, under a lock | server |
| `preferences-store.ts` | Reads and updates per-user review preferences under a lock | server |
| `project-root.ts` | Finds the project root from the environment or by walking up from the working directory; in demo mode, checks it is the launcher's temporary root, and finds the code root (the checkout) apart from it | server |
| `redact-job-state.ts` | `redactJobState`: the last redaction of a job's messages before a read route answers | server |
| `running-job.ts` | `fetchRunningJob`, the browser's one reader of `GET /api/sync/current`; `planFromJob`, the sync screen's rows for a job this page did not launch; `syncHref` | client |
| `rejected-request.ts` | `logRejectedRequest`: the record of a request refused before a route, holding nothing the caller chose | server, and the proxy |
| `row-patch.ts` | Validates and applies one row edit inside the session lock: finished or imported rows refuse it, and the category and split rules run | server |
| `sanitize-row-update.ts` | Narrows a request body to a valid `RowUpdate`, naming the bad fields, and holds the text-size limits | server |
| `server-boot.ts` | What the boot hook runs: demo mode's boot step (when on), configure the log file, record the run (`server-run.ts`), load credentials once, start the session prune in the background; and `logRequestError`, the `request.failed` record of a request that failed on the server (the route's pattern, where, Next's digest) | server |
| `server-boot.edge-stub.ts` | A throwing stand-in for `server-boot.ts`, used only when `next dev`'s edge compiler bundles the boot hook (the production build has no edge part, DECISIONS #117) | build only |
| `server-run.ts` | What the log says about a server run as a whole: what started and with which configuration, how it ended, how the run before it ended, and any error nothing caught (DECISIONS #170) | server |
| `reconcile-client.ts` | `loadReconcile`: the browser's one reader of `GET /api/reconcile` for the dashboard chips and the reconcile page; tells a 409's message from any other failure and drops a view of the wrong shape. Also the browser's one caller of the two reconcile POST routes (`postReconcile`, `postClearedChange`) and `differingRows`, the count of listed rows that still differ from the bank | client |
| `reconcile-commit.ts` | The two YNAB writes behind `POST /api/reconcile/[accountId]` and its `/cleared` (DECISIONS #157): `commitReconcile` (refusals in a fixed order under one lock per account, one read, the chunked `PATCH` of `{ id, cleared }` with every answer verified, a read-back on an unknown outcome, then the reconcile record) and `changeCleared` | server |
| `reconcile-status.ts` | `buildReconcileView`, behind `GET /api/reconcile`: each configured account's stored balance check and reconcile record, read from their results directories, with its state against YNAB's cleared balance now, whether its last sync's rows still wait for review, and whether a later sync than the check's saved none; read-only | server |
| `session-store.ts` | Session access for routes: validate the id, heal on read (refusing a newer schema with a 409), `readSessions` (the summaries and the files that could not be read), `mutateSession`, the read-change-write lock, and the retention prune under that lock (`pruneFinishedSessions`, `scheduleSessionPrune`) | server |
| `setup-chrome.ts` | Setup's Chrome check: one launch at a time, and one that worked counts for a minute | server |
| `store-notices.ts` | `captureWithNotices`: runs one best-effort capture for the import and close routes and turns a failure, or a copy the write kept aside (named from the project root), into a `StoreNotice` for the answer (DECISIONS #134) | server |
| `sync-decisions-store.ts` | Writes reconciliations and ignores to the ledger, and removes an ignore, under a lock | server |
| `sync-jobs.ts` | The job registry: start a job, spawn the worker, fold its events, cancel, clean up; `runningJobKind` and `getRunningJob` say what is running now | server |
| `sync-months.ts` | The months-to-sync range and its wording, shared by the dropdown and the route | both |
| `sync-runner.ts` | What the sync screen drives: the real runner that posts and polls, and the simulated one | browser |
| `utils.ts` | `cn` for class names, and a key-event helper for row buttons | browser |
| `waiting-rows.ts` | `hasWaitingRows` / `accountHasWaitingRows`: whether an account's waiting review session still holds rows, the one rule a balance check and a reconcile commit both refuse on, and the balance view waits on; `accountHasWaitingRows` also refuses a commit while a session file cannot be read | server |
| `with-timeout.ts` | `withTimeout`: runs one request under a deadline, aborting it and rejecting when it passes; the sync screen's runner and YNAB's notice gate both use it | browser |
| `write-lock.ts` | A promise-chain lock for a store that is one file, kept once per store name for the whole process | server |
| `ynab.ts` | Builds the YNAB client from the loaded token; in demo mode, aimed at the stand-in | server |
| `ynab-acknowledgement.ts` | YNAB's third-party notice, acknowledged once: `isYnabAcknowledged` (the file under `data/`, matched to the notice's hash; always true in demo mode), `recordYnabAcknowledgement`, and `requireYnabAcknowledged`, the 428 `getYnabToken` and `startSyncJob` throw before it (DECISIONS #158) | server |
| `notifications.ts` | Server-side notification settings (`data/notification-settings.json`, off by default), SSE subscriber registry for open tabs, and macOS `osascript` dispatch when no tab is open | server |

### `web/src/lib/import/`

The import route's stages (DECISIONS #135). The route (`web/src/app/api/sessions/[id]/import/route.ts`) is their sequence: it takes the session lock, gets the YNAB client inside it and hands it to the two stages that call YNAB; no stage imports the client getter or the session store.

| Module | What it does | Runs on |
|---|---|---|
| `attempt.ts` | What an import leaves behind: the `ImportAttempt` for the session file, and the log's `import.*` records (DECISIONS #174) | server |
| `captures.ts` | `captureImportOutcome`: after the session file is written, records the aliases, the reconciliations and the ignores, each best effort, and says whether the ledger took both | server |
| `create-rows.ts` | `buildCreates` (the create bodies, the rows held back after an unanswered create, the import-id maps) and `createNewRows`: the one batch create, the unconfirmed marks after an answer that never came, and the account read-back that confirms a duplicate answer (DECISIONS #128) | server |
| `fold-results.ts` | Marks each row with its outcome, narrows the duplicate lists to the rows skipped, works out the learnable aliases and the ledger drafts, sets the status and builds the answer. No I/O | server |
| `progress.ts` | `ImportProgress`, what YNAB has accepted so far in one import, and `unsavedImportError`, the 500 for a session save that failed after YNAB accepted or may have accepted writes | server |
| `select-rows.ts` | The approval gate (the transfer-label lookalike, the income-only policy, then "not ready", one error per row) and the partitions of new and pending rows by request body. Pure | server |
| `update-rows.ts` | `buildUpdates` and `updatePendingRows`: one update per approved pending row, and the read-back that proves a split conversion landed | server |

### `web/src/stores/`

Client state, in memory only. Nothing is kept in browser storage.

| Module | What it does |
|---|---|
| `journey-store.ts` | What carries between screens: the sync plan, the chosen number of months, the job the sync screen follows and the one the server says is running, and the review notices until they are dismissed (DECISIONS #134) |
| `session-store.ts` | The review state: loaded sessions, filters, selection, row edits with optimistic revert, bulk actions, propagation |

### Other web directories

Not enforced by the guard test. Listed so the map is complete.

| Path | What is in it |
|---|---|
| `web/src/app/` | Pages: dashboard at the root, `sync` (`?kind=check` follows a balance check), `review`, `sessions`, the single-session `session/[id]`, and `reconcile/[accountId]` (one account's balance check, with Reconcile). The app's own error screens: `error.tsx` (a page failed to render), `global-error.tsx` (the root layout failed; its own document) and `not-found.tsx` (an address with no page), all through `components/error-screen.tsx`. API routes under `api/`, listed in [ARCHITECTURE.md](../ARCHITECTURE.md#8-api-routes). The fonts: `fonts.css` declares the committed files under `fonts/`, one folder per family with its licence, and sets the `--font-*` variables `globals.css` consumes (DECISIONS #88) |
| `web/src/instrumentation.ts` | The boot hook: hands over to `server-boot.ts` in the Node runtime, and its `onRequestError` writes a request that failed on the server to the log (`logRequestError`) |
| `web/src/proxy.ts` | Next 16's proxy (the renamed middleware, Node.js runtime; DECISIONS #117). Runs before a page, a route or a static file is served: refuses, and logs, a `Host` that is not a loopback name, and any request from another site except the owner opening a page by a link |
| `web/src/components/dashboard/` | The dashboard (with each account's balance chip, "Check balances" and "Reconcile all matching" in `reconcile-all.tsx`), its configuration notice, Setup with the doctor checks, and the sync progress screen |
| `web/src/components/reconcile/` | The balance chip (`reconcile-chip.tsx`) and one account's balance-check page (`reconcile-account.tsx`: Reconcile, and a cleared-status button on a listed row) |
| `web/src/components/review/` | Review tables, rows, the category cell, the split editor, headers, toolbars, dialogs, and the review notices (also shown on the dashboard) |
| `web/src/components/import/` | The import dialog |
| `web/src/components/pickers/` | Category picker and payee autocomplete |
| `web/src/components/onezero/` | The OneZero code dialog |
| `web/src/components/session/`, `shared/`, `empty-states/` | Session card, provider tile, empty state |
| `web/src/components/ui/` | shadcn primitives, vendored |
| `web/src/components/credentials-gate.tsx` | The overlay that blocks the app until credentials are loaded |
| `web/src/components/ynab-acknowledgement-gate.tsx` | YNAB's third-party notice over every page until it is acknowledged, once; none in demo mode (DECISIONS #158) |
| `web/src/components/sync-notifications.tsx` | Mounted in the root layout: connects to `/api/notifications/stream` and posts browser notifications when permitted |
| `web/src/components/running-sync-bar.tsx` | The header that says a sync or a check is running, with the way back to its progress (DECISIONS #1089) |
| `web/src/components/demo-banner.tsx` | The demo banner, a server component read per request (DECISIONS #129) |
| `web/src/components/browser-error-reporter.tsx` | Mounted in the root layout: reports the errors and rejected promises nothing in the page caught (DECISIONS #172) |
| `web/src/components/error-screen.tsx` | The error and not-found screens: fixed text, Try again, the way back to the dashboard, and a reference, never an error's message |
| `web/src/hooks/` | `use-keyboard-nav.ts`, `use-category-propagation.ts`, `use-error-reference.ts` (the reference an error screen shows: Next's, or that of the page's own report), `use-greeting.ts` (the dashboard's greeting for the browser's local time, neutral on the server), `use-now.ts` (the clock behind /sync's live timers), `use-refresh-on-focus.ts` (the review screens reload their sessions on window focus), and `use-row-editor-request.ts` (both review rows: dispatch keyboard requests to the matching row’s editor and restore row focus) |
| `web/src/scenarios/` | The cross-layer scenario suite and its harness |
| `web/e2e/` | Playwright specs |

## MCP servers

Optional. See [the MCP section](../ARCHITECTURE.md#13-the-optional-mcp-servers).

### `mcp-servers/israeli-banks/src/`

| Module | What it does |
|---|---|
| `index.ts` | Standard-input bootstrap for the server |
| `israel-day.ts` | A copy of two helpers from `src/sync/calendar.ts`. Keep the two in step |
| `login-check.ts` | Watches Visa Cal's login request and reports, as yes/no only, whether it carried the saved username and password, plus the response status (DECISIONS #96) |
| `accounts-logins.ts` | Reads `logins` from `config/accounts.json` for the server, refusing one it cannot use without quoting it, and names the app's token item; imported by `index.ts` alone, because it reads a file and the environment (DECISIONS #175) |
| `login-source.ts` | Where one login is in 1Password (a `logins` entry of `config/accounts.json`: vault, item, field names, each optional), the one rule that makes its `op://` reference, and one login's saved OneZero token in the token item's JSON (DECISIONS #175) |
| `onezero-client-pem.ts` | `pinOneZeroClientPemPath`: names OneZero's client certificate file (`<root>/config/onezero-client.pem` unless the user set `YNAB_SYNC_ONEZERO_CLIENT_PEM`) for the patched library, in every process that calls OneZero; `repoRootOfServerModule` (DECISIONS #119) |
| `op-name.ts` | The patterns a 1Password vault, item or field name must match |
| `scraper-client.ts` | `ScraperClient`: wraps `israeli-bank-scrapers`. Given credentials it never calls `op`; without them it reads each field with `op read` |
| `self-signed-client-pem.ts` | A fresh self-signed certificate and key in one PEM, for the tests' throwaway OneZero file and the demo's (DECISIONS #119, #129) |
| `tools.ts` | Tool schemas and dispatch |
| `types.ts` | Provider types, the required credential fields per provider, and item-name resolution |

`mcp-servers/israeli-banks/src/test-support/throwaway-client-pem.ts` makes a fresh self-signed certificate and key at test time, for every test that needs a OneZero PEM file; the root suite imports it too.

### `mcp-servers/review/src/`

| Module | What it does |
|---|---|
| `app-client.ts` | `ReviewAppClient`: the server's only way to the app, four requests on loopback (the waiting list, one session, one row PATCH marked `agentProposal`, the balance-check status read), redirects refused, ids checked first, the app's refusals surfaced as text, and "the app is not running" said plainly (DECISIONS #131) |
| `app-types.ts` | The subset of the app's session JSON this server reads (it cannot import `src/sync`) |
| `app-url.ts` | `resolveAppUrl`: `YNAB_SYNC_APP_URL`, default `http://127.0.0.1:3141`, held to a loopback `http` URL; mirrors `src/sync/ynab-base-url.ts` |
| `index.ts` | Standard-input bootstrap for the server |
| `product.ts` | The server's copy of the product's display name, held equal to `src/sync/product.ts` by `src/ci/product-name.test.ts` |
| `review-view.ts` | What the tools show: the session list, a page of rows with what may be proposed on each, the category list |
| `tools.ts` | Tool schemas and dispatch: `review_list_sessions`, `review_get_rows`, `review_propose` (at most 25 rows, strict input: no blank payee or memo, no control or direction-override characters; refused rows reported per row), `review_reconcile_status` (states and balances, no rows) |

`mcp-servers/review/src/test-support/fake-app.ts` is a real loopback HTTP server that records every request, plus JSON builders; `guards.test.ts` reads the source for any other route or request.
