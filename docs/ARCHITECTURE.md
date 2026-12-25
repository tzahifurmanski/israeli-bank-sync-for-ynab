# Architecture

How Israeli Bank Sync for YNAB is built. This document describes the code as it is. Where the
code falls short of what it intends, this document says so (the known gaps are at the end of
[section 11](#11-security-model)).

- The reasons behind the design are in the [decision records](DECISIONS.md). A reference like
  [17][d17] points at one of them.
- Where each module lives is in the [module map](reference/module-map.md).
- Rule-level detail is in [docs/reference/](README.md#reference).

`src/ci/docs-guards.test.ts` fails when this document names a path that does not exist, or when
its API paths are not exactly the routes on disk. It cannot check the prose, so keep the prose
true when you change the code.

## 1. What the system is

Israeli Bank Sync for YNAB copies transactions from Israeli banks and credit cards into
[YNAB](https://www.ynab.com). It is a single-user app: it runs locally, on the machine of the
person whose accounts it syncs, and imports into one YNAB budget. There is no hosted service.

The product is a local web app:

1. `npm run app` starts it. 1Password asks once.
2. The **dashboard** lists the mapped accounts. The user picks what to sync.
3. A **sync** logs in to each bank, fetches rows, matches them against YNAB, and suggests a
   payee and a category for each new row.
4. The user **reviews** every row: approve, change, split, mark as a transfer, or ignore.
5. **Import** writes the approved rows to YNAB.

Three properties shape everything else:

- **Nothing reaches YNAB without review.** Rules and history only suggest. [8][d8] [20][d20]
- **There is no AI in the money path.** Categorisation and matching are deterministic:
  suggestions come from YNAB history, learned aliases and configured rules, and a person
  approves every row. The optional MCP servers let an AI agent read bank data, write to
  YNAB, or propose payees and categories on review rows, but only when the user runs them.
  [24][d24] [131][d131]
- **The bank side cannot be tested in CI.** Scrapers drive real bank sites, and one provider
  blocks an IP address for days after too many logins. The design keeps as much logic as
  possible in pure modules that can be tested without a bank. [28][d28] [61][d61]

Two MCP servers also exist, for driving a sync or a review from an AI agent's MCP client.
They are optional and are described in [section 13](#13-the-optional-mcp-servers). A demo mode
runs the same app on invented data with no bank and no YNAB, and connects to nothing off the
machine while it runs, described in [section 3](#demo-mode). [129][d129]

## 2. System context

```mermaid
flowchart LR
    user(["User"])
    browser["Browser"]
    op[("1Password")]
    banks[("Banks and card companies")]
    ynab[("YNAB API")]

    subgraph machine ["The user's machine"]
        launcher["Launcher<br/>scripts/app.ts"]
        server["Next.js server<br/>web/"]
        worker["Sync worker<br/>scripts/sync-cli.ts"]
        files[("config/ and data/<br/>JSON files")]
    end

    user --> launcher
    user --> browser
    launcher -->|"starts"| server
    browser -->|"HTTP on port 3141"| server
    server -->|"one read at boot,<br/>write-back on change"| op
    server -->|"spawns, job on stdin"| worker
    worker -->|"events on stdout"| server
    worker -->|"scrapes with a real browser"| banks
    worker -->|"reads history"| ynab
    server -->|"creates and updates"| ynab
    worker -->|"writes sessions,<br/>reads rules and ledger"| files
    server -->|"reads and updates sessions,<br/>writes ledger and aliases"| files
```

Who talks to what:

| Outside system | Reached by | For |
|---|---|---|
| 1Password, through the `op` command | The server only | One read of every login at boot; a write when a OneZero token or phone is saved |
| Banks and card companies | The worker only | Scraping, through `israeli-bank-scrapers` and a Chromium it controls |
| YNAB API | The worker reads; the server reads and writes | History for matching; creating and updating transactions on import |

The worker never calls `op`, and the browser never sees a credential. [55][d55]

## 3. Processes at runtime

Three processes, each started by the one before it.

### The launcher

`scripts/app.ts`, with its decisions in `src/launcher/`:

1. Probe port 3141. If this app already answers, open the browser and exit. Before that, compare
   the build it reports (`build` on the status route: the commit and time it was built from) with
   this checkout, and when it is out of date say so and what to run: stop it, then
   `npm run app -- --build`. Another commit counts only when git shows a watched file changed
   between the two, or cannot tell. The launcher never stops or rebuilds a running app. If something else
   holds the port, or it accepts and does not answer within 3 seconds, stop with a hint. A slow
   port is treated as taken: it is usually this app waiting at its 1Password prompt. [38][d38]
   [140][d140]
2. Say what to run when `node_modules` is behind the checkout (`package-lock.json` against npm's
   record of the install, and every patch against its package); the launcher never runs
   `npm install` itself. Then rebuild the web app when there is no build, when `--build` was
   passed, or when a watched file (the sources, the lockfiles, `patches/`, `.nvmrc`) is newer than
   the build. A Node older than `engines` gets a warning, never a refusal. [140][d140]
3. Start `next start` on port 3141, bound to the loopback interface only, and stay attached so
   1Password can prompt in the same terminal. Forward Ctrl-C to it. [68][d68]
4. Open the browser once the server answers.

On macOS, `npm run service -- install` adds a launchd agent that starts the same server at
login, through `scripts/service-start.ts`: no build, no browser, and nothing when the port is held
([decision 182](decisions/0182-a-launchd-agent-starts-the-app-at-login.md)).

The launcher never calls `op` itself. `npm run app` runs it as `node --import tsx`, so the
process a signal reaches is the launcher itself, the one that forwards it to the server. Under
the `tsx` CLI it was a supervisor that SIGKILLs a script slow to answer a signal, which left
`next start` running on its own. [83][d83]

### Demo mode

`npm run demo` (`scripts/demo.ts`, its lifecycle in `src/launcher/demo-launcher.ts`) runs the
same three processes on invented data, with the two outside systems replaced: the banks by the
demo bank (`src/demo/demo-bank.ts`) and YNAB by a stand-in on 127.0.0.1
(`src/demo/ynab-stand-in.ts`, serving the in-memory model `src/demo/ynab-model.ts` that the
scenario suite also uses). The launcher:

1. Uses the app's own build, building only when there is none; a stale build gets one line,
   and `--build` is refused while port 3141 or 3151 answers as this app.
2. Starts the stand-in, then creates a temporary project root and writes the demo's config
   into it through the app's own writers (`src/demo/demo-root.ts`, data in
   `src/demo/demo-dataset.ts`).
3. Starts `next start` on port 3151 (never 3141) on loopback with an allow-listed environment
   and `YNAB_SYNC_DEMO=1`, and forwards signals to it.
4. On the server's exit waits for the workers it saw the server start (listed with `ps` every
   second, and once more at a forwarded signal before the server gets it), closes the
   stand-in and removes the root. When the server stopped on its own, or a worker outlived the
   wait, it watches the root's path for a few seconds and removes it again if a late write made
   it again.

The switch has one reader, `src/sync/demo-mode.ts`. While it is on, the server and the worker
refuse a root the launcher did not make, use only the demo credential bundle (`op` refuses to
run), send YNAB calls only to the recorded stand-in and only with the demo token, and each
process installs `src/sync/demo-net-guard.ts`, which refuses any connection, lookup or datagram
that would reach an address off this machine and every network resolver. A worker thread
started in the launcher or the worker gets the same guard as a preload before its first line
(esbuild starts one for a transform tsx makes after the guard); an `eval` thread, and any thread
in the server, is refused. It is a backstop inside the launcher, server and worker, not a
sandbox: the first run's build and other child processes run without it. The worker signs in to the demo bank and never loads the scraper library, and
its demo OneZero account needs no client certificate. Every page shows a demo banner
(`web/src/components/demo-banner.tsx`). [129][d129]

### The server

A Next.js 16 app in `web/`, bundled with webpack, not Turbopack (every `next dev` and
`next build` passes `--webpack`; [117][d117]). At boot, `web/src/instrumentation.ts` hands over
to `bootServer()` in `web/src/lib/server-boot.ts`. It first points the log file at `data/logs/`
(see [Logs](#logs) below), then calls `loadCredentials()` in `web/src/lib/credentials.ts`
exactly once, then, when retention is switched on, starts the session prune in the background
([section 10](#10-data-at-rest)):

- `config/accounts.json` says which logins there are and where each one is in 1Password; one
  `op inject` reads them all, with the YNAB token and the saved OneZero token. Like every `op`
  call it is bounded at 120 seconds, so a 1Password prompt nobody answers ends in the gate's
  Retry instead of holding the server. [175][d175] [130][d130]
- The bundle is held in memory for the life of the process. Its state is one of `unloaded`,
  `loading`, `ready`, `error`.
- Every secret value is registered with `src/sync/redact.ts` before anything can log.
- A failed load does not stop the server. The UI shows a blocking gate
  (`web/src/components/credentials-gate.tsx`) with "Unlock 1Password & Retry".
- The app writes one item of its own, `<item>-tokens`, when a OneZero sign-in gives it a token or
  a phone. Memory is updated first and the item second. If the write fails the bundle is marked
  `dirty` and the gate offers "Retry save". A login item is never written. [162][d162]

Server state that must be shared across routes lives on `globalThis`: the credential bundle,
the job registry, the per-session locks, the pending OneZero code request, the OneZero token
freshness set, the redaction registry, the log file's write queue and the session prune's
schedule. The reason is that the server holds more than one copy of a module: `next dev` gives
each route its own, and the production build bundles the boot hook apart from the routes, so a
module-level variable would be one per copy. [17][d17] [35][d35] [125][d125] All of it is lost
on restart.

### The worker

`scripts/sync-cli.ts`, one per sync job. The server spawns it in its own process group, and
writes one JSON job description to its standard input: which accounts, the date range, and the
credentials those accounts need. The worker answers with one JSON event per line on standard
output. [17][d17]

The spawned process is the worker itself: Node with tsx's loader (`node --import`), from
`src/sync/worker-command.ts`. It is never the `tsx` command, which runs the script in a second
process and relays signals to it, re-sending a cancel or killing the worker when it answers late.
Running it directly also makes the server the worker's parent, so the worker notices when the
server dies. [81][d81]

It is the only place the scrapers and their browser are loaded, and the only code that creates
a session file.

Every run is timed (`src/sync/sync-timings.ts`): the job, setup, each pause, each account and
each login, the login split by the scraper library's progress events. The worker writes one
report per run and says on standard error where it is; `scripts/sync-timings.ts` shows runs,
builds a baseline and compares a run against it. [90][d90]

### Logs

`src/sync/log-file.ts` is the one writer of `data/logs/events.jsonl`, one JSON record per line.
[125][d125], [170][d170]. [reference/observability.md](reference/observability.md) describes the
record, the events, the error codes and how to investigate a failure.

- Server code logs through `logEvent`: an event of the catalogue (`log-events.ts`), which fixes
  its level and the attributes it may carry, and for a failure a code (`error-codes.ts`) that says
  what to check. It prints text to the terminal and appends the record.
- A failure that is caught acts on every path or says beside the `catch` why it is quiet
  (`silent-ok:`). `src/ci/silent-failure.test.ts` reads every one. [176][d176]
- The worker never opens the file: only the server configures one, at boot. The worker prints each
  of its records on stderr as one marked line (`workerRecordLine`), and the server, which reads that
  stream anyway, checks it and writes it under the job's ids (`logWorkerOutput`). Any other line is
  kept as text. In the worker `logEvent` prints such a line too (`logAsWorker`), so a module both
  share logs the same way in each. [173][d173], [176][d176]
- A sync or a check is a step of the request that started it: the job carries a `traceparent`, and
  each timed step of the worker (`step-log.ts`) and each YNAB call (`ynab-call-log.ts`) is logged
  inside it. The session file names the job and the trace that wrote it, and the rule behind each
  match. [173][d173]
- A record takes its trace from the running code (`trace-context.ts`), so nothing passes it along.
  The boot is one trace.
- A page calls the app only through `apiFetch` (`web/src/lib/api-fetch.ts`), which starts a trace
  and sends it. `observeRoute` (`web/src/lib/observed-route.ts`) continues it, answers with it in
  `x-trace-id`, and writes one record for each write and each failed request. A failure on the
  screen shows the trace's first eight characters as its reference. [172][d172]
- The boot records what runs: version, commit, Node, the state of each config file and whether a
  budget is configured (`web/src/lib/server-run.ts`). The exit is recorded too, so the next boot
  can say that a run ended without one. An error nothing caught is recorded; Next only prints it.
- `npm run logs` (`logs-command.ts`) reads the records back and joins them with the timing
  reports and a session's counts. It only reads and prints no row.
- Every text is redacted when it is queued and again as it is written, before an over-long record
  is cut and before it becomes JSON. Ids are kept as they are, and only a UUID or hex of an id's
  length counts as one. Control characters (C0, C1, DEL, U+2028/U+2029) are written as visible escapes, in
  the file and on the terminal. A record holds diagnostics: what failed, where, with which file,
  job, account id or provider; never a request body, a session row, a payee name or an amount.
  It can name YNAB accounts, 1Password items and session ids; the decision lists exactly what.
- One promise chain writes, so no line is split and lines keep their order. The file rotates at
  5 MB and ten files are kept. The directory is 0700 and each file 0600, and a symbolic link
  there is refused. A failed write prepares the directory again and retries once; a second
  failure drops those records, is reported once on the terminal, and leaves a `log.records_lost`
  record once writing works again. The same record more than five times in a minute is counted
  instead of written. At exit the queue is written
  synchronously, but a write already in progress then can be lost. Nothing reaches the caller.
- No route returns the log. The job state and the credentials status name the file only while
  the server writes one, and the sync screen and the credentials gate show it only then.
- A request that fails on the server outside the app's handlers (a page that cannot render, a
  route handler that throws past its catch) reaches the log through Next's `onRequestError`
  hook in `web/src/instrumentation.ts`, which calls `logRequestError` (`server-boot.ts`): one
  `request.failed` record with the route's pattern (never its address), where it failed and Next's `digest`. The
  page's error screen shows that digest as its reference and nothing else of the error. An
  error thrown in the browser is not logged by the app: no route takes logs.

### Error screens

`web/src/app/error.tsx` (a page failed to render, inside the root layout, so the demo banner
and the credentials gate stay), `global-error.tsx` (the root layout failed; its own document and
a full-page link home) and `not-found.tsx` (an address with no page, a 404) render
`web/src/components/error-screen.tsx`. Every one shows fixed text: a thrown error can quote bank
text, a payee or a file path, so its message and stack never reach the page. The one thing taken
from the error is Next's `digest`, and only when it has a reference's shape (`errorReference`).
An error in the page has no digest: the screen reports it to `POST /api/client-errors`, without
its message, and shows that report's reference once the server has it. `browser-error-reporter.tsx`,
in the root layout, reports what no screen caught. [172][d172]
"Try again" is Next's `retry` (refresh the route, then render it again). There is no
`loading.tsx`: every page is a client component that renders its own loading state at once.

### One sync, end to end

```mermaid
sequenceDiagram
    participant B as Browser (sync screen)
    participant S as Server (sync-jobs.ts)
    participant W as Worker (sync-cli.ts)
    participant X as Banks
    participant Y as YNAB

    B->>S: POST /api/sync (account ids, months)
    Note over S: Reserve the one job slot.<br/>Load accounts, check credentials,<br/>spend OneZero tokens.
    S->>W: spawn, job on stdin
    S-->>B: job id
    W->>Y: history, categories, payees, accounts (once)
    loop each account, one at a time
        W->>X: log in and fetch, window by window
        W->>Y: this account's transactions
        Note over W: classify, match, categorise,<br/>write the session file
        W-->>S: events: phase, counts, session, done or error
        Note over W: store the account's balance check
    end
    W-->>S: all-done
    loop every second
        B->>S: GET /api/sync/status
        S-->>B: job state
    end
```

**Starting.** `startSyncJob` in `web/src/lib/sync-jobs.ts`:

- **One job at a time.** The slot is reserved before the first `await`, so two requests cannot
  both pass the check. A second request gets a 409 carrying the running job's id, and the
  screen attaches to that job instead of failing. [35][d35]
- **A job is busy until its worker process has closed**, not until its status says so. A start
  waits a few seconds for a previous worker to close, kills the leftover process of a finished
  job, and does not spawn if a cancel arrived while it waited. A worker that writes no event
  for 40 minutes is stopped. (decision 76)
- A missing or invalid `config/accounts.json`, or a request none of whose accounts it still
  has, produces a finished job with a job-level `config` error and no accounts, never a sync of
  the example file or of a file read in part; `/sync` paints every planned row from that error.
  Credentials that are not loaded are a job-level `auth` error the same way. When only some
  requested accounts are missing from the file, the others sync and each missing one is in the
  job already failed as `config`. [36][d36] [122][d122]
- Accounts whose provider needs a visible browser run first, while the user is still at the
  screen. [21][d21]
- A stored OneZero `idToken` is reusable and every sync logs in with it, until a sign-in on the
  OneZero phone app revokes it: OneZero keeps one phone sign-in per account. A legacy single-use
  OTP token works for one login only: the server tracks which of those are unused and gives an
  account with a spent one a `tokenExpired` error without starting it. [22][d22] [66][d66]
  [94][d94] [100][d100]

**Inside the worker.** `runSyncJob` in `src/sync/sync-cli-core.ts`:

1. Load the provider rules and category rules. A rules file the app cannot use stops the whole
   job before any bank is contacted, with one `job-error` event (type `config`) naming the
   file, the place and the fix; the worker then exits normally. [20][d20] [122][d122]
2. Fetch the shared YNAB context once, every read at the same time: 18 months of transactions
   for the payee history, categories, payees and accounts. Load the aliases and the ledger.
   [102][d102]
3. Check that every transfer target named in the rules is a real YNAB account. A bad target
   fails only that provider's accounts, as a `config` error. [36][d36]
4. Run every bank at once, each in a lane of its own; Isracard and Amex are one bank. Inside a
   lane, the accounts run one after another. [102][d102] Accounts on one login (a provider and
   its 1Password item) share its sign-in: the first signs in for each window, and a later one
   picks its own card from that result, with no browser and no pause. [99][d99] Before each
   further login to the same bank, and between two fetch windows of one account, the lane waits
   `SYNC_STAGGER_MS` (45 seconds by default) while the other banks keep going. [65][d65] Before
   that pause it tells the screen which account waits, and for how long. [103][d103]
5. A failure in one account is reported for that account, and the job continues. [33][d33]

**Reporting.** The server folds each event into the job state with the pure reducer in
`src/sync/job-state.ts`. Worker stderr is read line by line, redacted, and goes to the server's
terminal and to the log file, tagged with the job id; it is never sent to the browser. The
job's start, each account that failed and why, and the job's end are logged too. The browser polls once a second, and gives up after five failed
polls in a row. The server stamps when each bank pause ends as it reads the `waiting` line,
and the screen ticks once a second between polls: it shows how long the sync has been running
and counts each pause down. [105][d105]

**Stopping.** "Cancel sync" calls `POST /api/sync/cancel`. The server sends SIGTERM to the
worker's process group, and SIGKILL five seconds later. The worker gives the current step 1.5
seconds and then exits. It also watches its parent process, and stops when the server dies.
[36][d36] [52][d52] The screen says "Sync cancelled" only once the server has confirmed it. Leaving
the screen, closing the tab or reloading does not cancel: the header shows the running job, found
through `GET /api/sync/current`, and the sync screen re-attaches to it. [1089][d1089]

A finished worker ends itself once its stdout and stderr have flushed. It does not wait for its
event loop to drain, because the scraper library leaves timers armed after a sign-in (120 s
after a Hapoalim one), and a job counts as busy until its worker has closed. [132][d132]

Chromium is not in the worker's process group: Puppeteer launches it detached, in a group of
its own. On SIGTERM the worker's Puppeteer closes it. A worker that is SIGKILLed, or crashes,
cannot. So the worker launches it with `--remote-debugging-pipe`: Puppeteer talks to it over
file descriptors 3 and 4 instead of a WebSocket port, and when the worker dies the kernel closes
the worker's end and Chromium exits on its own. [85][d85] As a backstop for a browser too
wedged to read its pipe, the worker also reports the pid of every process it starts, and when
it closes the server SIGKILLs the group of each one it did not report as exited. [84][d84]
The browser's temporary profile (bank cookies included) lives in a private directory the
server creates for each worker and passes as `PUPPETEER_TMP_DIR`. The server removes it when
the worker closes, after that kill, so a killed worker leaves no profile behind. [86][d86]

**Which runner.** The sync screen talks to a `SyncRunner`. A production build uses the real
one. `next dev` uses a simulated one that never contacts the server. The choice is compiled in
at build time, so setting the variable when the server starts does nothing. [15][d15] [19][d19]

## 4. The sync pipeline for one account

`runAccountSync` in `src/sync/run-account-sync.ts`. Every outside effect is passed in, so the
scenario suite runs this code for real against fakes. It reports four phases: `connect`,
`fetch`, `match`, `categorize`.

1. **Windows.** `src/sync/sync-windows.ts` cuts the date range into pieces a provider accepts:
   3 months for Isracard and Amex, 6 for Hapoalim, 12 for OneZero, 4 for the rest. [65][d65] [66][d66]
   The range ends on today in Israel, which is also the day the lookback counts back from, so
   a sync just after midnight in Israel fetches that day's rows. [82][d82] [124][d124]
2. **Fetch.** Each window goes through `ScraperClient`
   (`mcp-servers/israeli-banks/src/scraper-client.ts`). When one login returns several cards,
   the configured card number picks one. The worker never guesses. [33][d33]
3. **Normalise.** A row's date becomes the Israel calendar day it was charged, through
   `src/sync/calendar.ts`. The scrapers stamp local midnight, so the conversion uses the real
   time zone rules and never a fixed offset. [34][d34]
4. **Deduplicate** rows that appear in two windows.
5. **Classify.** The provider rules look at every row before matching. See
   [section 5](#5-suggesting-a-payee-and-a-category).
6. **Match** against the account's YNAB transactions. See the tiers below.
7. **Set aside** rows dated in the future, which YNAB rejects, and rows a rule says to skip.
8. **Build the session.** Resolve a payee and a category for each new row, hold out rows the
   user ignored before, and write the file.

Every sync writes its own session, even when an open one covers the same account and the same
date range: the bank and YNAB change within a day. The newest session supersedes the older ones
(`waitingSession`). [101][d101]

### Match tiers

`matchTransactions` in `src/sync/match-transactions.ts`, which lists the tiers in their order;
each tier is one function in `src/sync/match-tiers.ts` that returns the YNAB row it claims and
never marks it claimed itself ([133][d133]). A YNAB row is **pending** when it is uncleared and
has no import id: the user or a schedule entered it, and the bank has not confirmed it. Each
YNAB row can be claimed once. The tiers run in this order, and the first one that fits wins.

| # | Tier | What must agree | Outcome |
|---|---|---|---|
| 1 | Import id | The id this app would write. An old-format id also needs the date within 3 days and the exact amount | Matched |
| 2 | Ledger | The ledger says this bank row was already reconciled with that YNAB row | Matched |
| 3 | Settled row | Exact amount, date within 1 day, YNAB row not pending | Matched |
| 4 | Pending row | Exact amount, date within 1 day, YNAB row pending | Pending update |
| 5 | Restated amount | Same bank reference and date; the amount changed since import. Only when exactly one bank row could have written that id | Matched |
| 6 | Old-format id, date only | An old-format id, date within 3 days | Matched |
| 7 | Transfer placeholder | A rule calls the row a transfer, and YNAB holds a pending transfer to the same account within 3 days. The amount is not compared | Pending update |
| 8 | Pending row by payee | Payee names match, exact amount, date within 3 days | Pending update |
| 9 | Pending row by payee, near amount | Payee names match, amount within 5 shekels, date within 3 days | Pending update |
| 10 | Merged into a schedule | YNAB merged an earlier import into a scheduled row. Exact amount, date within 10 days, one candidate only | Matched |
| 11 | No match | | New row |

Before any tier runs, every row's exact import id reserves its YNAB row, so a weaker tier can
only take a row that no fetched bank row owns by id (decision 70). Then tiers 1 to 4 run for
every row. Tiers 5 to 10 run afterwards, on the rows still unmatched.

- **Matched** rows need nothing and are only counted.
- A **pending update** is offered for review. On import the YNAB row is updated in place.
- A row matched by import id is offered again as a pending update when its YNAB twin still has
  no category.

[4][d4] [31][d31] [40][d40] [43][d43] [48][d48] [57][d57] [64][d64]

### The import id

`ys:{provider}:{yymmdd}.{end of the bank reference}.{amount in milliunits}`, at most 36
characters. The provider is cut to 8 characters. The date and the amount are never shortened;
the bank reference gives way.

The date and the amount are part of the id because one bank's reference names the counterparty,
not the transaction, so a monthly payment carried the same reference every month. [40][d40] Ids in
the old format, `ys:{provider}:{bank reference}`, are still recognised and never written.

Amounts are converted to YNAB's milliunits with `toMilliunits`, which rounds half away from
zero. All later arithmetic is on integers.

## 5. Suggesting a payee and a category

Two rule files and two learned stores feed the suggestions. None of them imports anything.

**Provider rules** (`src/sync/provider-rules.ts`, configured in `config/provider-rules.json`)
classify a bank row before matching. A rule can mark a row as:

- a **transfer** to a named YNAB account, with no category;
- a row to **skip**;
- a row whose **payee** is taken from the bank memo;
- a row with a fixed **category**;
- or leave it **regular**.

A rule's result is kept in a map keyed by the row object, so it follows the row through
matching and session building without being copied onto it. [20][d20] [11][d11]

**Resolution** for a regular row, in `src/sync/session-writer.ts`, first hit wins:

1. A **learned alias** for the bank description gives the payee. Its category comes from that
   payee's history. [18][d18]
2. The **payee history** has this description exactly.
3. An **existing YNAB payee** name is contained in the description. [9][d9]
4. Otherwise the payee is the raw description, with no category.
5. If there is still no category, the **category rules** (`src/sync/category-rules.ts`) are
   tried. They are ordered, and the first rule that matches decides, even when its category
   name turns out to be unknown or ambiguous. [23][d23]

The payee history is built from 18 months of YNAB transactions and is aware of direction: a
payee's usual category for money out can differ from its category for a refund.

**The category policy** (`src/sync/category-policy.ts`) is checked at every point a category is
assigned: "Inflow: Ready to Assign" is never put on money going out. [60][d60]

**Transfers** are a separate kind of row. A transfer is sent to YNAB by the target account's
transfer payee id, never by a payee name, and takes no category. The label shown for one comes
only from `transferPayeeLabel`, and that label is kept out of every payee path so it cannot be
learned as a payee. [29][d29]

**Splits.** When a payee's history is a split, the row gets a split suggestion in place of a
category. YNAB's "Split" pseudo-category cannot be assigned, and is recognised by not being in
the list of assignable categories, never by a fixed id. [25][d25]

## 6. Review and import

### Reviewing

`/review?accounts=…` loads the waiting session of each account in scope and shows their
rows in one table. The waiting session is the account's latest session, if it is not done;
`waitingSession` in `src/sync/waiting-session.ts` is the one rule, shared with the dashboard
and the sync plan (decision 72). Row ids are local to a session, so the screen keys every row by
`{session id}::{row id}`. [16][d16]

A row is exactly one of: a single category, a transfer, or a split.

Every edit is a `PATCH` to one row:

1. The body is parsed and narrowed by `web/src/lib/sanitize-row-update.ts`. A route never casts
   a body.
2. `mutateSession` in `web/src/lib/session-store.ts` takes the session's lock, reads the file,
   applies the change, and writes it back. It is the only way an existing session changes.
3. `composeRowUpdate` decides the final patch. If the change leaves an approved row no longer
   approvable, the row goes back to pending. `rowIsApprovable` is the one rule for "can this row
   be imported", and the client, the bulk route and the import route all use it. [32][d32]

Approving a row fills its category into rows with the same payee or the same bank description
that have none. The fill is applied to those rows in the open review, where the user still
has to approve them. No separate store of payee categories is kept. [59][d59]

The client updates the screen first and the server second. A failed save restores the rows it
touched and shows a notice. [37][d37]

### Importing

```mermaid
sequenceDiagram
    participant B as Browser
    participant R as Import route
    participant F as Session file
    participant Y as YNAB
    participant L as Ledger and aliases

    B->>R: POST /api/sessions/[id]/import
    Note over R: take the session lock
    R->>F: read
    Note over R: 409 if the session is finished.<br/>Keep approved rows that pass<br/>every check.
    R->>Y: create all new rows, one batch
    Y-->>R: created, plus duplicate import ids
    loop each pending update
        R->>Y: update one row
        opt the update made it a split
            R->>Y: read it back
        end
    end
    Note over R: mark rows, set the session status
    R->>F: write
    Note over R: release the lock
    R->>L: record aliases, reconciliations, ignores
    R-->>B: counts and per-row errors
```

The route file is this sequence and nothing more. Each step is a stage module under
`web/src/lib/import/`: the approval gate and partitions, the batch create with its read-back,
the pending updates, the fold into rows and answer, the record of the attempt, and the captures. The route takes the YNAB
client inside the lock and hands it to the two stages that call YNAB; no stage can reach YNAB,
the session or the stores any other way. [135][d135]

The rules that matter:

- **The lock covers the whole import**, YNAB calls included, so an edit cannot land in the
  middle of one. [32][d32]
- **Every row has a category, or is a transfer or a complete split.** A row that does not is
  reported and left approved. [8][d8]
- **New rows are created cleared and unapproved**, so they wait for the user's approval inside
  YNAB as well. [62][d62]
- **A duplicate import id is not a success.** YNAB remembers the id of a deleted transaction and
  silently refuses to create it again. Such a row is marked skipped and flagged, never imported,
  and recorded as an ignore with its reason, so the next sync keeps it under "Ignored" and says
  why instead of offering it again. The app never creates it without its import id.
  [32][d32] [128][d128]
- **A create YNAB never answered may have landed.** Only a 4xx answer proves nothing was
  written. After a timeout, a network failure or a 5xx, the rows of the batch are marked. A
  later import holds back a marked row that has no import id, since YNAB could not recognise a
  second copy, and the next sync shows whether YNAB has it. A marked row whose id YNAB answers
  is a duplicate counts as created only when a read-back of the account finds a live transaction
  with that id, and a marked row cannot be edited meanwhile. [128][d128]
- **A pending update writes the bank's date and amount** over the user's estimate, but only on
  a row that is uncleared, is not a split and is not locked. The memo starts from the one
  already in YNAB. [44][d44]
- **A split is read back** after an update, because YNAB accepts some split changes and quietly
  does nothing.
- **Row errors do not fail the request.** The session becomes `partially_imported` and can be
  imported again.
- **Learning happens last.** After the session file is safely written, the route records
  learned aliases, then reconciliations, then ignores. Each is best effort. A payee that a rule
  set is never learned as an alias. [18][d18] [20][d20]

### Finishing without importing, and ignoring

`POST /api/sessions/[id]/close` ends a review with nothing imported. The session becomes
`closed`. [58][d58]

Ignoring a row (the ✕) means "never offer this again". When the review is imported or closed,
each ignored row is written to the ledger. Later syncs still build the row, then hold it in the
session's `ignoredRows`, where the review lists it under "Ignored (N)" with an Un-ignore
button. A row that is only left untouched is not recorded and returns on the next sync. [47][d47]
In a finished review Un-ignore only releases the ledger entry: the row leaves the group, is not
revived in that review, and the next sync offers it. A finished session, and an imported row in
any session, opens read-only. [134][d134]

The close route records to the ledger before it changes the status, inside the lock, so that
repeating a close after a disk error is a real retry. The import route records after its write.
Whether the capture went through is kept on the session (`ledgerCaptured`, which the import
route writes in a second small write), and a repeat close runs it again only when it did not,
so it never puts back an ignore released since from a newer session. What a capture has to tell
the person (a failure, a file set aside) is in the answer as `storeNotices`, shown on the review
screens and the dashboard until dismissed. [134][d134]

### The ledger

`data/sync-decisions.json` remembers two things YNAB cannot tell the app:

- **Reconciliations.** A pending row the app updated has no import id, and YNAB does not allow
  one to be added. The ledger records which bank row became which YNAB row, so the next sync
  does not offer it again. Marking such rows cleared is not a substitute: YNAB ignores date and
  amount changes on a split, so a split would come back as a duplicate. [57][d57] [43][d43]
- **Ignores.** [47][d47]

Entries are dropped after a year. To have a row offered again, delete its entry.

The ledger is reached in two ways, and there is no third. The worker only looks: a ledger it
cannot use costs that one sync its memory, with a message, and the file is not touched. The
server changes it through one function that loads, applies the change and writes, so a new
ledger is never written over one that could not be loaded: a file that is not a usable
ledger is moved aside first, a file that cannot be read fails the write, and a file with a
damaged part is copied before that part is dropped. The learned aliases follow the same
rules. [69][d69]

### The balance check

A person can check whether an account is ready to reconcile. `POST /api/reconcile/check` starts a
worker job of `kind: 'check'`. It runs through the same lanes, pauses and shared sign-ins as a
sync, reads each account's provider balance and a short window of rows, and compares them with
the same account in YNAB (`src/sync/reconcile-check.ts`, exact match tiers only). It writes one
result file per account and nothing else: no session, and nothing to YNAB.

A sync leaves the same file beside each session it writes, so a person who syncs and imports needs
no check to reconcile. `src/sync/sync-check-capture.ts` keeps what the sync's own sign-in returned:
the balance or the bills, and the rows. Nothing is compared then, because the sync's rows are not
in YNAB yet; the file is marked `savedBy: 'sync'` and its lists are empty. The sync gets exactly
the rows it would get without this. A check that cannot be saved is logged and leaves the sync as
it was. [178][d178]

`GET /api/reconcile`
turns the files and YNAB's cleared balance now into a state per account: matches, mismatch,
no balance, stale (older than a day), waiting for review (the last sync's rows are not in YNAB yet,
so nothing is compared), not checked, or reconciled. It also compares a fresh
check with YNAB's rows again: a card's and a sync's every time, a check job's of a bank or Max
account when it lists rows or its cleared balance moved. [177][d177] When YNAB cannot be read, a
check job's result is shown as stored and a sync's as not compared. [178][d178] With
`?accountId=` it answers for that account alone and reads no other account's check, record or
rows: the account's own page asks that way, so a row click there does not read every card's
history again. The gate is exact, in
milliunits, with no adjustment row. A check of an account whose review still has pending rows is
refused before any sign-in. [155][d155]

A card of Isracard, Amex or Visa Cal is checked against its bill, not its cleared balance. The
patch keeps the bills the scraper already reads, the worker carries each row's billing date and
the bills into the check, and `src/sync/reconcile-bill.ts` picks the newest bill that matches
the sum of YNAB's rows up to it (the upcoming bill, else the last one charged). The check
stores that bill and the ids that would be reconciled, and the chip names the bill. A card
payment created from the bank stays uncleared on the card's side, so the check also lists the
payments the bill waits for, and a person marks them cleared on the page first. The check also
keeps the bills, so it can be compared again. The commit of a bill check compares it with its
own read of the account and has its own gate over the rows up to the bill, those payments and
the reconciled sum, never the account's cleared balance. It refuses another bill than the page
showed, or more rows, and records the bill's date. [163][d163] [164][d164] [177][d177]

### Reconciling an account

A matching account is reconciled by a person's click. `POST /api/reconcile/[accountId]`
(`web/src/lib/reconcile-commit.ts`, the rules in `src/sync/reconcile-commit.ts`) runs under one
lock per account. It refuses, in a fixed order and before anything is sent, a running job, a
waiting review session, a session file that cannot be read (it may hold one), a missing, changed
or stale check, a missing or different balance and, for a bank or Max account, a YNAB balance that
moved since the check. A bank or Max account is then read once and requires four
numbers to be equal: the check's provider balance, the balance the page showed, YNAB's cleared
balance and the sum of the `cleared` and `reconciled` rows. The write is a bulk
`PATCH /transactions` of `{ id, cleared: 'reconciled' }` only, in chunks of 200, and each answer
is verified: every sent id must come back `reconciled`. A chunk that is not confirmed, or that
failed, stops the run and the account is read back; only a read-back that finds every row
reconciled turns it into a success, and otherwise the answer is a 502 with the counts. A success
writes `data/reconcile/reconciled/<account>.json`, which makes `GET /api/reconcile` say
`reconciled` while it is newer than the check and, for a bank or Max account, YNAB's balance has
not moved. A card checked by its bill does not compare the balance: once its check is compared
again, it is `reconciled` only while that check still agrees with the recorded bill, and
otherwise shows the check's own state. [177][d177]
`POST /api/reconcile/[accountId]/cleared` changes one listed row's cleared status, `uncleared` or
`cleared`, for at most 200 ids that the check lists once it is compared again with YNAB. The app
never changes a `reconciled` row
and has no un-reconcile. [157][d157]

## 7. State models

**A session** is one account's sync, waiting for review.

```mermaid
stateDiagram-v2
    [*] --> pending_review: worker writes the file
    pending_review --> imported: import, no row errors
    pending_review --> partially_imported: import, some row errors
    partially_imported --> imported: import again, no errors
    partially_imported --> partially_imported: import again, errors remain
    pending_review --> closed: finish review
    partially_imported --> closed: finish review
    imported --> [*]
    closed --> [*]
```

`imported` and `closed` are both finished. Code asks `isSessionDone(status)` and never compares
the status with `imported`, because that would treat a closed session as still open. [58][d58]

**A row** in a session:

```mermaid
stateDiagram-v2
    [*] --> pending: session built
    pending --> approved: approve
    approved --> pending: un-approve, or an edit made it un-approvable
    pending --> skipped: ignore
    skipped --> pending: un-ignore
    approved --> imported: import succeeded
    approved --> skipped: YNAB reported a duplicate import id
    imported --> [*]
```

**A dashboard account** is derived, never stored: `review` when its waiting session has rows
not yet imported, `stale` when the last sync is older than two days or there was none, otherwise
`fresh`. [14][d14]

**A sync job** is `running`, then `done`, `cancelled` or `error`. `error` means the whole job
failed: no config, no credentials, or the worker died. A failed account does not fail the job;
each account carries its own phase and error. [35][d35] When every account failed, the sync screen
says that no account synced, not that the sync completed. [54][d54]

## 8. API routes

All under `web/src/app/api/`. Every handler, GET included, calls `requireSameOrigin` as its
first statement: the request must carry a loopback `Host` and must not come from another
site. A request also passes `web/src/proxy.ts` before it reaches a route. Section 11
has both. [68][d68]

| Method | Path | What it does | Changes |
|---|---|---|---|
| GET | `/api/credentials/status` | Credential status and item names, never a value; the build it runs | nothing |
| POST | `/api/credentials/reload` | Reads the logins from 1Password again | memory |
| POST | `/api/credentials/persist` | Retries a failed save of the OneZero token | 1Password |
| GET | `/api/acknowledgement` | Whether YNAB's third-party notice is acknowledged, and the notice's hash | nothing |
| POST | `/api/acknowledgement` | Records the acknowledgement for the current notice | acknowledgement file |
| GET | `/api/notifications/settings` | Whether macOS notifications (when no tab is open) are enabled | nothing |
| POST | `/api/notifications/settings` | Persists the macOS notifications setting | notification settings file |
| GET | `/api/notifications/stream` | Server-Sent Events stream for open app tabs; tracks tab presence | nothing |
| POST | `/api/accounts` | Adds, edits, or removes an account mapping or `logins` entry under the lock | `config/accounts.json` |
| POST | `/api/category-rules` | Adds or updates an exact-payee rule in `config/category-rules.json` from a review correction | `config/category-rules.json` |
| GET | `/api/preferences` | Per-user review preferences (`detailsInMemo`, off by default) | nothing |
| PATCH | `/api/preferences` | Updates per-user review preferences | preferences file |
| GET | `/api/dashboard` | Accounts joined with their sessions, the sync plan, and the state of every config file | nothing |
| GET | `/api/setup` | The doctor's checks with 1Password skipped, or just 1Password on an explicit click (`X-Check-1Password: 1`) | nothing |
| GET | `/api/sessions` | Session summaries; with `?waiting=1`, each account's waiting session only (for the review MCP server) | nothing |
| GET | `/api/sessions/[id]` | One full session | nothing |
| PATCH | `/api/sessions/[id]/transaction/[rowId]` | Edits one row; with `agentProposal`, an agent's proposal on a pending row only | session file |
| PATCH | `/api/sessions/[id]/transaction/bulk` | Approves or ignores many rows | session file |
| POST | `/api/sessions/[id]/import` | Writes approved rows to YNAB | YNAB, session file, ledger, aliases |
| POST | `/api/sessions/[id]/close` | Finishes a review without importing | session file, ledger |
| POST | `/api/sessions/[id]/ignored/[rowId]/restore` | Un-ignores a row | ledger, session file |
| POST | `/api/sync` | Starts a sync job | spawns the worker |
| GET | `/api/sync/status` | The job's state | nothing |
| GET | `/api/sync/current` | The job running now, if any | nothing |
| POST | `/api/sync/cancel` | Stops the job | signals the worker |
| GET | `/api/reconcile` | Each account's balance-check state against YNAB's cleared balance; `?accountId=` gives one account and reads no other | nothing |
| POST | `/api/reconcile/check` | Starts a balance-check job | spawns the worker |
| POST | `/api/reconcile/[accountId]` | Marks YNAB rows reconciled when the check is fresh: every cleared row when the balances agree (bank, Max), or a card's rows up to its bill when their sum equals it | YNAB, reconcile record |
| POST | `/api/reconcile/[accountId]/cleared` | Marks listed rows uncleared or cleared so the balance can match | YNAB |
| POST | `/api/onezero/otp/request` | Asks OneZero to phone a code through | OneZero, memory |
| POST | `/api/onezero/otp/verify` | Checks the code and stores the new token | OneZero, 1Password |
| GET | `/api/ynab/accounts` | YNAB accounts, for the transfer picker | nothing |
| POST | `/api/client-errors` | Records an error in a page, without its message | log file |

Route conventions:

- A body is parsed, never cast. [32][d32]
- The catch-all of every route is `errorResponse` in `web/src/lib/api-errors.ts`, so an internal
  message is never echoed to the client. [35][d35]
- Every handler runs in `observeRoute`, after the origin guard. A failure a route words itself is
  `refusal(status, message)`, so its record says why. [172][d172]
- A session id is checked against a strict pattern before it is joined to a path.

Each route's parameters, request body, responses and status codes are in
[openapi.yaml](openapi.yaml) (OpenAPI 3.1), written for a client or an agent that calls the
running app. Its description states the rules above, that there is no authentication, and that
approve and import are meant for the review screen. `src/ci/openapi-guard.test.ts` holds its
routes and methods equal to the route files and checks that every reference in it resolves. It
does not compare the shapes with the code. [127][d127]

## 9. Code map and layering

| Layer | Path | Depends on |
|---|---|---|
| Sync core | `src/sync/` | nothing outside itself, except provider types from the banks server and the OneZero certificate from the scraper library |
| Credentials | `src/credentials/` | the `op` command |
| Launcher logic | `src/launcher/` | nothing |
| YNAB client | `src/ynab/` | the YNAB API, the `op` command |
| Entry points | `scripts/` | all of the above, and the bank MCP server's client |
| Web server and UI | `web/` | sync core, credentials, the YNAB client |
| Banks server | `mcp-servers/israeli-banks/` | `israeli-bank-scrapers` |

The full list of modules is in the [module map](reference/module-map.md).

**The layering rule.** `src/sync/` never imports from `web/` or `scripts/`. Its modules are
split by where they can run:

- **Pure modules** hold the logic and are imported by the browser too. `src/sync/matcher.ts`
  (a re-export of the matching, import-id, payee, payload and approval modules),
  `src/sync/splits.ts` and `src/sync/review-merge.ts` are in the client bundle. They must never
  import a Node API.
- **File-backed twins** do the reading and writing: `src/sync/sync-decisions-io.ts` beside
  `src/sync/sync-decisions.ts`, `src/sync/category-rules-io.ts` beside
  `src/sync/category-rules.ts`.
- `src/sync/run-account-sync.ts` and `src/sync/sync-cli-core.ts` take every outside effect as
  an argument. `scripts/sync-cli.ts` supplies the real ones. The scenario suite supplies fakes.

**One build wrinkle.** The shared code imports its neighbours with a `.js` extension, which the
web bundler cannot follow, so `web/next.config.ts` lists an alias for each such file. A new
relative import in a shared module needs a new alias. Only a web build catches a missing one.

**One copy.** `mcp-servers/israeli-banks/src/israel-day.ts` duplicates two helpers from
`src/sync/calendar.ts`, because the two packages use different module systems. Keep them in
step. [34][d34]

## 10. Data at rest

Everything the app stores is a JSON file on the user's disk. There is no database. All of it
is ignored by git.

| Path | What it holds | Written by | Read by | If it is lost |
|---|---|---|---|---|
| `data/sessions/` | One file per account per sync: the rows to review, the suggestions, and a copy of the categories and payees at sync time | The worker creates; the server updates, and removes old finished ones | Server, worker | Sync again. Edits not yet imported are gone |
| `data/sync-decisions.json` | The ledger: reconciliations and ignores | Server | Server, worker | Reconciled rows are offered once more. **Ignored rows all come back**. Restore from `data/backups/` |
| `data/reconcile/checks/` | One file per YNAB account: the latest balance check (the provider's balance, the window, the row differences, and what it compared, the bank rows and a card's bills and off-cycle debits, which the server compares again and never returns as kept) | The worker, in a check job or beside a sync's session | Server (`GET /api/reconcile`, and the two routes that change YNAB for it) | The account shows "Not checked" until the next sync or check |
| `data/reconcile/reconciled/` | One file per YNAB account: when the app last reconciled it and the cleared balance it reconciled (the schema version, the account, the time, the balance in milliunits) | Server (`POST /api/reconcile/[accountId]`) | Server (`GET /api/reconcile`) | The account reads `matches` again after the next check; reconciling it again changes 0 rows |
| `data/sync-timings/` | One timing report per sync run (the newest 100), and `baseline.json`, the median of runs the user chose | The worker; the timings script writes the baseline | The timings script | Past timings, and the baseline to compare against |
| `data/backups/`, `config/backups/` | For the ledger, the learned aliases and category rules: one snapshot per day the file was rewritten (the newest 14), and any file that was moved or copied aside before a write | Server | The user, to restore | Nothing is lost, but there is nothing to restore from |
| `config/accounts.json` | Which YNAB account maps to which provider and card | The user, or the server (`POST /api/accounts`) | Server | No account can be synced |
| `config/provider-rules.json` | Provider rules: the only copy (the committed example is a template no loader reads) | The user | Worker; the server reads its state for the dashboard | No row is classified; the dashboard's "Configuration files" list and the worker's stderr say so |
| `config/category-rules.json` | Category rules: the only copy | The user, and the server from review corrections | Worker; the server reads its state for the dashboard | No convention suggests a category; the dashboard's "Configuration files" list and the worker's stderr say so. Restore from `config/backups/` |
| `config/payee-aliases.json` | Learned payee aliases: the only copy | Server, on import | Worker | Renames must be made again. Restore from `config/backups/` |
| `data/logs/` | `events.jsonl` and up to nine rotated copies (`.1` is the newest): the server's records and the worker's stderr, redacted | Server only | The user | Only the history of what went wrong |

- Every write goes through `src/sync/write-json-atomic.ts`: a temporary file at mode 0600, then
  a rename, so a crash cannot leave half a file. [36][d36]
- The ledger and the learned aliases are each one document, rewritten whole, and cannot be
  rebuilt from YNAB. They are read and changed through `src/sync/store-file.ts`, which
  snapshots the file before the first write of a day and keeps an unusable or partly
  usable file aside instead of replacing it. A snapshot dated D is the file as it stood
  before D's first write, unless the file was set aside earlier that day. The restore steps,
  and what each one loses, are in the decision record. [69][d69]
- Each config file has a committed example and a JSON schema in `config/`. The examples are
  generic copy-me templates: no loader reads them, and the user's real values live only in
  the gitignored live files. A test checks the examples, and the test fixtures in
  `src/sync/test-support/fixtures/`, against the schemas. At run time every live file is
  checked against the same schemas by one validator, `src/sync/config-files.ts`: a missing
  file is a state, an unknown key a warning, anything else makes the file unusable, and a
  message names the file, at most five paths and the fix, never a value. The rule engines'
  own checks run after it. [92][d92] [122][d122]
- The ledger and the session files have a schema version. A session file is written with
  `schemaVersion` (`SESSION_SCHEMA_VERSION` in `src/sync/types.ts`); one without it is
  version 1. One from a newer version is refused with a 409, skipped by listings and never
  removed, and the file is left untouched. [125][d125]
- **Session files are kept until the user sets a retention period.** With
  `YNAB_SYNC_SESSION_RETENTION_DAYS` set to a number of days, a finished session is removed that
  long after it finished. Never an unfinished one, never the newest session of an account,
  never an account's three newest finished ones, never one without an account id, and never a
  file whose name is not its id (`src/sync/session-retention.ts`). The server prunes at boot
  and after an import or a close, in the background. It logs how many it will remove first;
  each removal is then decided again, against the directory as it is, and done under that
  session's lock, with any temp file a crash left beside it. A GET never prunes. When a newer
  sync writes a session for an account, older open sessions of that account are closed
  (`superseded: true`, `finishedAt` set) and become eligible for retention; un-imported
  superseded sessions do not count toward the three newest finished slots. [125][d125]
  [1084][d1084]
- Credentials are never on disk. They live in 1Password and in the server's memory.

## 11. Security model

The app holds bank credentials in memory and can write to the budget. Its defences, and where
they stop:

**Credentials**
- Each login stays in its own 1Password item. The server reads the fields it needs once, at boot,
  and never writes to a login. [175][d175] [2][d2]
- Its one write is the OneZero token and phone, to an item of its own, `<item>-tokens`.
  [162][d162]
- One approval of `op` opens the whole 1Password account to that terminal session, whatever vault
  a login is in. [175][d175]
- No route returns a credential value. The status route returns names only.
- The worker receives the credentials it needs on standard input, never as arguments or
  environment, and never calls `op`. Its environment is an allow-list (`src/sync/worker-env.ts`),
  never the server's: a token or cloud key set in the shell does not reach the scraper code or
  the browser. [130][d130]
- `op` is always run with an argument list, never through a shell. A secret being written goes
  on standard input. Every call is bounded at 120 seconds and killed at the bound. [63][d63]
  [130][d130]

**Leaks through text**
- Every secret value is registered with `src/sync/redact.ts`, in the server and again in the
  worker, since they are separate processes. Text sent to the browser passes through `redact`
  or is a fixed message, and the worker's stderr and the sync status messages are redacted
  before they are shown.
- The server's own diagnostics go through `src/sync/log-file.ts`, which redacts
  the message and the error's stack before it prints them and again as it writes the log file.
  The registry of secret values is one per process (on `globalThis`), so the values the boot
  hook registers are known to every route. A test parses the server code and fails on any
  other way to the terminal (`console` in any form, `process.stdout`, `process.stderr`). What the app does not control is Next.js's
  own output (an exception it catches outside a route's `errorResponse`, its start-up
  messages): that reaches the terminal only, unredacted, and is never sent to a browser.
  [125][d125]
- Routes answer errors through `errorResponse`, which returns a fixed message; the cause goes to the
  request's record, redacted.
- A page reports an error as a closed shape with no free text, so an error's message, which can
  quote a payee, never reaches the log. [172][d172]

**Reachable from this machine only**
- The server listens on the loopback interface, `127.0.0.1`. A device on the same network
  cannot connect to it. Every command that starts the server carries the flag, and a test
  sweeps the scripts, config and workflow files for one that does not. [68][d68]
- `web/src/proxy.ts` (Next 16's name for a middleware, run in the Node.js runtime;
  [117][d117]) refuses any request whose `Host` header is not `localhost`, `127.0.0.1` or
  `[::1]`, pages and static files included. That is the defence against DNS
  rebinding, where a page on another site gets the browser on this machine to send its
  requests here. It must read the header: Next builds `request.url` from its own configured
  host name, so the URL reads `localhost` whoever is asking.
- The same file refuses a request a browser marks as coming from another site, whatever the
  path. The one exception is the user opening a page by a link from elsewhere. The rule
  does not look at the path, because Next decodes a path before matching a route and a rule
  keyed on a path's spelling can be stepped around.
- Every route handler, GET included, calls `requireSameOrigin` in
  `web/src/lib/origin-guard.ts` as its first statement. It makes the same `Host` check, refuses
  a request with no `Host` at all, and refuses every cross-site request with no exception.
  This is what protects the data and the writes if the proxy is ever skipped. A test
  calls each handler with four foreign requests, and reads its source to confirm the guard
  comes first. [56][d56]
- Next's image optimizer is off, so `/_next/image` does not exist. Left on, it fetched a
  local address by calling the route itself, with the caller's method and no headers, which
  let a page on another site reach a route handler.
- No other site may frame the app: every response carries `X-Frame-Options: DENY` and
  `frame-ancestors 'none'`. Approve and Import write to the real budget, and inside a frame
  they could be clicked unseen.
- A client that sends a loopback `Host` and no browser headers, such as `curl` on this
  machine, is let through. A program already running on this machine is outside what this
  defends. The review MCP server is such a client: it sends nothing a browser would, and
  nothing here was loosened for it. [131][d131]

**What an agent can change through the review server**
- Only what a row PATCH carrying `agentProposal` allows, checked by `applyRowPatch` under the
  session lock: the payee, the category (one the session offers; the income-only rule applies)
  and the memo of a row still pending review. Never a review status, a split, a transfer, an
  approved, skipped or imported row, or a finished session. Nothing reaches YNAB until a person
  approves the row and imports. [131][d131]
- A row where the agent still owns any field is never approved by "Approve auto-categorized"
  and always counts as needing review (`isTrustedSuggestion`). An approval from a review tab
  that has not seen the agent's latest proposal on a row is refused (409) and the tab reloads.
- Bank descriptions and memos reach the agent as they are: other people wrote them, so they are
  prompt-injection input to the agent. The review server limits what the agent can do here, not
  with its other tools. [131][d131]
- Under `next dev` only, Next serves its own development endpoints before the proxy
  runs. They expose source code, not sessions or credentials. The limits are listed in the
  decision record.

**Known gaps.** These are real:

| Gap | Planned fix |
|---|---|
| Session files hold full bank rows in plain text, and are kept until the user sets a retention period. Even then open ones stay until they are finished | none yet |
| Next.js's own console output is not redacted and not in the log file | none yet |

## 12. Invariants

Rules the code relies on. "Held by" says what stops a change from breaking the rule.

| Rule | Held by | Decision |
|---|---|---|
| One sync job at a time | The slot is reserved before the first `await` in `startSyncJob`; tests | [35][d35] |
| Only the worker loads the scrapers and creates sessions | Structure: one entry point | [17][d17] |
| An existing session changes only through `mutateSession` | Convention; the concurrent-edit scenario | [32][d32] |
| The import's YNAB calls run inside its session lock, and its captures after the write | `web/src/lib/import/route-structure.test.ts` reads the import route and its stages; `route-error-coverage.test.ts` holds the stages to the route rules | [135][d135] |
| JSON files are written only through `writeJsonAtomic` | Convention. Two fallback scripts break it | [36][d36] |
| A ledger or alias file that could not be loaded is never overwritten | By construction: `src/sync/store-file.ts` exports no plain write, only an update that loads first. Its tests cover each outcome; a scenario runs a sync and an import over an invalid ledger | [69][d69] |
| A store has one write lock for the whole process | By construction: `web/src/lib/write-lock.ts` exports only the shared lock. Each store's test writes from two copies of its module at once | [69][d69] |
| The server listens on the loopback interface only | `src/ci/loopback-bind.test.ts` sweeps for a start command without the flag; `web/e2e/host-guard.spec.ts` probes the running servers | [68][d68] |
| Every request's `Host` is a loopback name, read from the header and never from `request.url` | `web/src/proxy.test.ts`, which also fails if the proxy gains a `matcher`; `web/e2e/host-guard.spec.ts` | [68][d68] |
| Every route handler, GET included, calls `requireSameOrigin` as its first statement | `web/src/lib/route-guard-coverage.test.ts` calls each handler with four foreign requests and reads its source | [68][d68] |
| `/_next/image` does not exist | `web/src/lib/security-headers.test.ts`; `web/e2e/host-guard.spec.ts` | [68][d68] |
| Route errors go through `errorResponse` | `web/src/lib/route-error-coverage.test.ts` | [35][d35] |
| Every route handler runs in `observeRoute`, named by its own method and path, and answers a failure through `refusal` or `errorResponse` | `web/src/lib/route-observed-coverage.test.ts` | [172][d172] |
| A page calls the app only through `apiFetch` | `web/src/lib/client-fetch-coverage.test.ts` | [172][d172] |
| A bank date becomes a calendar day only through `src/sync/calendar.ts` | Convention; time-zone matrix tests | [34][d34] |
| Finished means `isSessionDone`, never `status === 'imported'` | Convention | [58][d58] |
| Nothing is imported without a category, a transfer target or a complete split | `toYnabTransactions` throws; `rowIsApprovable` | [8][d8] |
| A transfer goes by payee id, and its label is never a payee | Tests on each of six guards | [29][d29] |
| The income-only rule lives in `src/sync/category-policy.ts` alone | Tests at each call site | [60][d60] |
| The Split pseudo-category is recognised by structure, never by id | By construction | [25][d25] |
| A payee set by a rule is never learned as an alias | The import route's filter | [20][d20] |
| A payee an agent proposed is never learned as an alias until a person changes it | The import route's filter (`agentOwnsPayee`); the agent-proposal scenario | [131][d131] |
| An agent's proposal changes only a pending row's payee, category and memo, and never approves | `applyRowPatch`'s agent branch (`route.agent.test.ts`); the review server has no other route (`mcp-servers/review/src/guards.test.ts`) and the agent-proposal scenario runs it against the real routes | [131][d131] |
| A row an agent touched is never approved unseen: one high-confidence rule, `isTrustedSuggestion`, and an approval names the row's `agentRevision` | `src/ci/trusted-suggestion-rule.test.ts` fails on any other `'high'` comparison; the row and bulk route tests; the agent-proposal scenario | [131][d131] |
| `src/sync/session-writer.ts` does not import the rules engine | A web build fails without the alias | [20][d20] |
| Demo mode has one switch, and nothing it does reaches a real system | `src/sync/demo-mode.test.ts`, `src/ci/demo-network.test.ts`, `src/credentials/op-exec.test.ts` | [129][d129] |
| The scraper library is pinned to one exact version and patched | `package.json`; patch verification tests | [61][d61] |
| These documents name every module and every route | `src/ci/docs-guards.test.ts` | [67][d67] |
| Only the log writer appends to a file, and it redacts every line as it writes | The lint rule on `appendFile`; `src/sync/log-file.test.ts`; `web/src/lib/server-log-coverage.test.ts` fails on a `console.*` call in server code | [125][d125] |
| A session file is removed only when retention is switched on, under its session lock, by the retention rule, and never by a GET | `web/src/lib/session-store.prune.test.ts`; `web/src/lib/session-prune-callers.test.ts` parses the source and allows the prune's three call sites only | [125][d125] |
| A session file from a newer version is never read, changed or removed | `src/sync/session-writer.test.ts`; `web/src/lib/session-store.prune.test.ts` | [125][d125] |
| `docs/openapi.yaml` describes every route and method, and no other | `src/ci/openapi-guard.test.ts`, with the route discovery in `src/ci/api-routes.ts` shared with the docs guard | [127][d127] |

## 13. The optional MCP servers

Two servers let an AI agent drive a sync or a review by hand, from any MCP client. The app does
not need them. They share code or routes with it, which is why they are here. [1][d1]

**`mcp-servers/israeli-banks/`** has two tools: `israeli_banks_list_providers` and
`israeli_banks_fetch_transactions`. It reads each credential field from 1Password on every
fetch, from where `config/accounts.json` says each login is. Dates are `YYYY-MM-DD` in Israel time
and the end date is inclusive. [2][d2] [3][d3]

There is no YNAB server here. An agent that needs the budget uses YNAB's own MCP server
(`https://api.ynab.com/mcp`), connected read-only when it also has the review server; the
project's earlier YNAB server was removed. Its API client moved to `src/ynab/`, where the app,
the worker, the demo and the scripts use it. [156][d156]

**`mcp-servers/review/`** has four tools: `review_list_sessions` and `review_get_rows` read the
running app's waiting review sessions, `review_reconcile_status` reads each account's balance
check (states and balances, no rows), and `review_propose` proposes a payee, a category (by id,
from the session's own list) and a memo on rows still pending review, at most 25 per call, each
with a reason. It is the one server that works through the app: its only requests are
`GET /api/sessions?waiting=1`, `GET /api/sessions/[id]`, the row PATCH and `GET /api/reconcile`, on loopback
(`YNAB_SYNC_APP_URL`, default `http://127.0.0.1:3141`), so the guards, the session lock and
`applyRowPatch` apply to it as to the browser. The PATCH carries an `agentProposal` marker; the
agent branch of `applyRowPatch` holds the rules in the app, and records each value as the
agent's (`categorySuggestion.source: 'agent'`, `agentPayee`, `agentMemo`), which review shows as
a neutral "Agent" chip and the import never learns as an alias. Nothing approves, skips or
imports but a person. [131][d131] [155][d155]

The app reuses two classes from them: `YnabClient` and `ScraperClient`. Given a token or
credentials directly, neither calls `op`.

The per-provider 1Password items must stay: the servers, the fallback scripts and the migration
still read them.

## 14. The scraper library and its patches

`israeli-bank-scrapers` is pinned to one exact version (6.13.3) and changed by one patch file
under `patches/`, applied on every install. The patch adds an end date for fetches, a longer
wait for Hapoalim's login redirect, a client certificate and Android TLS profile for OneZero,
detection of a wrong Visa Cal password, a wait for a Cloudflare challenge page, and a skip of
the Isracard/Amex card-balance page, which the app never reads. A second patch, for a loading
crash in a browser helper, was retired with 6.13.0. The move to 6.13.3 kept the patch as it
was, since upstream changed none of the files it touches. [61][d61] [46][d46] [97][d97] [159][d159]

The patch carries no key material. OneZero's client certificate and key are read at run time
from a local, gitignored file the user supplies, `config/onezero-client.pem`, and every process
that calls OneZero names that file from its own project root. Without it only OneZero fails, with
a message saying what to put where. [119][d119]

A new version of the library is never merged on a green CI run alone, because CI cannot reach a
bank. The maintainer syncs one real account first. [28][d28]

## 15. How it is tested

| Layer | Where | What it proves |
|---|---|---|
| Unit, sync core | Jest over `src/` | The pure logic, including every match tier |
| Unit, MCP servers | Jest in each server | Tool handling and the two clients |
| Unit, web | Vitest over `web/src/` | Routes, stores and components |
| Scenarios | `web/src/scenarios/` | The real worker orchestrator, real files and real route handlers together, with only the project root, the scraper and YNAB faked |
| End to end | Playwright in `web/e2e/` | The screens, against two dev servers with fake credentials, and the whole demo against the demo launcher's production server |
| Guards | `src/ci/` | Workflow settings, and these documents |

In CI, nothing automated reaches a bank or the real budget. Run locally, Playwright's
`reuseExistingServer` reuses any server already listening on port 3141, which can be a live app on that
machine. Changes that need a bank or the real budget are checked by the maintainer on one
account.

## 16. Where to read next

- [Decision records](DECISIONS.md): why each choice was made.
- [Module map](reference/module-map.md): where each module lives.
- [reference/sync-logic.md](reference/sync-logic.md): matching, ledger, splits and import rules
  in full.
- [reference/web-gui.md](reference/web-gui.md): the web app's rules in full.
- [reference/setup-and-integrations.md](reference/setup-and-integrations.md): configuration,
  credentials, providers and the MCP servers.
- [reference/dev-process.md](reference/dev-process.md): commands, CI and the merge gate.
- [LESSONS.md](LESSONS.md): what went wrong before, and the rule each incident left behind.
- [STATUS.md](STATUS.md): what works today, the known issues and limits, and what is planned.

<!-- Decision links used above. -->

[d1]: decisions/0001-use-mcp-servers-instead-of-standalone-scripts.md
[d2]: decisions/0002-store-all-credentials-in-1password-and-read-them-with-the-cli.md
[d3]: decisions/0003-allow-a-custom-1password-item-name-per-account-mapping.md
[d4]: decisions/0004-match-transactions-by-import-id-then-date-and-exact.md
[d8]: decisions/0008-require-a-category-on-every-transaction-before-import.md
[d9]: decisions/0009-clean-up-provider-payee-names-before-import.md
[d11]: decisions/0011-auto-import-checking-account-transfers-and-review-the-rest-in-a-session.md
[d14]: decisions/0014-derive-the-dashboard-in-a-pure-view-model-module.md
[d15]: decisions/0015-model-the-sync-journey-as-routes-with-a-pluggable-sync.md
[d16]: decisions/0016-add-multi-account-review-alongside-the-single-session.md
[d17]: decisions/0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md
[d18]: decisions/0018-persist-learned-payee-renames-and-apply-them-first.md
[d19]: decisions/0019-production-builds-default-to-the-real-sync-runner.md
[d20]: decisions/0020-classify-rows-with-config-driven-provider-rules-always.md
[d21]: decisions/0021-run-hapoalim-sync-in-app-with-a-visible-browser.md
[d22]: decisions/0022-refresh-an-expired-onezero-token-inside-the-app.md
[d23]: decisions/0023-suggest-categories-from-an-ordered-config-driven-rule.md
[d24]: decisions/0024-remove-ai-entirely-and-retire-the-legacy-per-account.md
[d25]: decisions/0025-model-ynab-split-transactions-as-a-first-class-row-type.md
[d28]: decisions/0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md
[d29]: decisions/0029-guard-transfer-payee-labels-at-six-points-not-one-filter.md
[d31]: decisions/0031-make-the-provider-a-required-option-of-the-import-id.md
[d32]: decisions/0032-hold-the-session-lock-across-the-whole-import-capture.md
[d33]: decisions/0033-the-worker-never-guesses-the-card-one-accounts-failure.md
[d34]: decisions/0034-compute-israel-dates-with-intl-not-a-hand-coded-offset.md
[d35]: decisions/0035-run-one-sync-job-at-a-time-a-second-start-attaches.md
[d36]: decisions/0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md
[d37]: decisions/0037-revert-failed-bulk-actions-per-row-and-report-them-as-notifications.md
[d38]: decisions/0038-use-one-root-typecheck-program-treat-a-slow-port-as-taken.md
[d40]: decisions/0040-make-the-import-id-identify-a-transaction-by-adding-date.md
[d43]: decisions/0043-record-the-bank-amount-in-ledger-entries-clear.md
[d44]: decisions/0044-pending-updates-write-the-banks-date-and-amount-memo.md
[d46]: decisions/0046-carry-the-unreleased-onezero-mtls-fix-as-a-patch-hunk.md
[d47]: decisions/0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md
[d48]: decisions/0048-match-bank-rows-that-ynab-merged-into-a-scheduled.md
[d52]: decisions/0052-add-a-confirmed-cancel-sync-button-defer-pre-start.md
[d1089]: decisions/1089-a-sync-runs-until-cancel-or-the-app-stops.md
[d54]: decisions/0054-treat-a-refused-login-page-as-blocked-all-failed-sync-is-a-failure.md
[d55]: decisions/0055-keep-every-credential-in-one-1password-note-read-once-at-boot.md
[d56]: decisions/0056-guard-every-mutating-route-with-a-same-origin-check.md
[d57]: decisions/0057-remember-reconciled-rows-in-a-ledger-instead-of-marking.md
[d58]: decisions/0058-a-closed-status-ends-a-review-finished-means-imported-or-closed.md
[d59]: decisions/0059-propagate-a-category-within-the-review-only-with-no-persisted-store.md
[d60]: decisions/0060-enforce-the-income-only-category-rule-in-one-module-by-name.md
[d61]: decisions/0061-carry-scraper-fixes-as-a-patch-on-the-published-library.md
[d62]: decisions/0062-create-new-rows-cleared-and-unapproved.md
[d63]: decisions/0063-run-op-with-an-argument-list-only-and-never-print-a-secret.md
[d64]: decisions/0064-match-a-rule-classified-transfer-to-its-pending.md
[d65]: decisions/0065-allow-a-12-month-lookback-pausing-between-an-accounts.md
[d66]: decisions/0066-treat-a-onezero-token-as-single-use-one-window-and-a-freshness-gate.md
[d67]: decisions/0067-keep-one-file-per-decision-and-guard-the-docs-with-a-test.md
[d68]: decisions/0068-bind-to-loopback-and-check-the-host-header-on-every-request.md
[d69]: decisions/0069-never-write-a-new-store-over-one-that-could-not-be-loaded.md
[d81]: decisions/0081-spawn-the-worker-as-node-with-tsx-s-loader-never-the-tsx-cli.md
[d82]: decisions/0082-anchor-every-fetch-window-to-the-lookback-start-not-the-previous-window.md
[d83]: decisions/0083-run-the-launcher-as-node-with-tsx-s-loader-never-the-tsx-cli.md
[d84]: decisions/0084-kill-the-browsers-own-process-group-when-the-sync-worker.md
[d85]: decisions/0085-chromium-talks-to-the-worker-over-a-pipe-and-dies.md
[d86]: decisions/0086-the-server-removes-the-browser-profiles-a-killed-worker-leaves.md
[d90]: decisions/0090-time-every-sync-run-and-measure-speed-changes-against-a-baseline.md
[d92]: decisions/0092-config-examples-are-templates-only-the-live-files-are-read.md
[d94]: decisions/0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md
[d97]: decisions/0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md
[d99]: decisions/0099-accounts-on-one-bank-login-share-its-sign-in.md
[d100]: decisions/0100-accept-onezero-s-one-phone-sign-in-per-account-and-say-so.md
[d101]: decisions/0101-every-sync-writes-its-own-session-never-reusing-an-open-one.md
[d102]: decisions/0102-sync-every-bank-at-once-one-lane-per-bank.md
[d103]: decisions/0103-the-sync-screen-shows-a-bank-s-pause-between-sign-ins.md
[d105]: decisions/0105-the-sync-screen-shows-its-running-time-and-counts-each-pause-down.md
[d117]: decisions/0117-move-to-next-js-16-on-webpack-the-request-guard-becomes-a-proxy.md
[d129]: decisions/0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md
[d119]: decisions/0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md
[d122]: decisions/0122-config-errors-name-the-file-the-place-and-the-fix.md
[d124]: decisions/0124-read-israel-s-today-for-both-the-fetch-end-and-the-lookback-start.md
[d125]: decisions/0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md
[d127]: decisions/0127-describe-the-api-routes-in-openapi-held-equal-to-the-route-files.md
[d128]: decisions/0128-hold-back-unanswered-creates-without-an-import-id-ignore-duplicate-ids.md
[d130]: decisions/0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md
[d131]: decisions/0131-an-mcp-server-lets-an-agent-propose-on-pending-review-rows.md
[d155]: decisions/0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md
[d157]: decisions/0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md
[d162]: decisions/0162-keep-onezero-s-token-in-its-own-1password-item.md
[d132]: decisions/0132-the-sync-worker-ends-itself-once-its-output-has-flushed.md
[d133]: decisions/0133-split-matcher-ts-by-concern-one-function-per-tier-it-only-re-exports.md
[d134]: decisions/0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md
[d135]: decisions/0135-split-the-import-route-into-stage-modules-the-route-is-the-sequence.md
[d140]: decisions/0140-the-launcher-says-when-the-running-app-or-install-lags-the-checkout.md
[d156]: decisions/0156-agents-use-ynabs-own-mcp-server-for-the-budget.md
[d159]: decisions/0159-move-the-scraper-to-6-13-3-with-the-patch-unchanged.md
[d163]: decisions/0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md
[d164]: decisions/0164-a-card-is-reconciled-up-to-its-bill-after-its-payment-is-cleared.md
[d170]: decisions/0170-log-json-records-with-event-names-error-codes-and-traces.md
[d172]: decisions/0172-take-error-reports-from-the-app-s-pages-without-their-message.md
[d173]: decisions/0173-log-the-sync-worker-s-steps-failures-ynab-calls-and-matching-rules.md
[d175]: decisions/0175-read-each-login-from-its-own-1password-item-in-one-call.md
[d176]: decisions/0176-act-on-every-caught-failure-or-say-why-it-is-quiet.md
[d177]: decisions/0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md
[d178]: decisions/0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md
[d1084]: decisions/1084-close-superseded-sessions-and-bind-each-session-to-its-budget.md
