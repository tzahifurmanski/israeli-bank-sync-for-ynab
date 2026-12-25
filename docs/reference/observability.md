# Observability: the log, traces and how to investigate

How the app records what it does, so a person, or an AI session a person starts, can explain a
failure later from the files alone. The app only records. It diagnoses nothing itself, sends
nothing off the machine, and no route serves the log
([decision 170](../decisions/0170-log-json-records-with-event-names-error-codes-and-traces.md)).

## Contents

- [What is on disk](#what-is-on-disk)
- [Reading it](#reading-it)
- [How to investigate](#how-to-investigate)
- [What is not recorded](#what-is-not-recorded)
- [A record](#a-record)
- [Levels](#levels)
- [Traces](#traces)
- [What a record may never hold](#what-a-record-may-never-hold)
- [Adding an event or a code](#adding-an-event-or-a-code)
- [A failure that is caught](#a-failure-that-is-caught)
- [Events](#events)
- [Error codes](#error-codes)

## What is on disk

| Where | What | Kept |
|---|---|---|
| `data/logs/events.jsonl` | The records of the server and of the sync worker, and whatever else the worker printed as an error, one JSON record per line. Copies are numbered from `.1`, the newest | 10 files of 5 MB |
| `data/sync-timings/` | One report per sync: each account, sign-in, pause and step, with its length | The newest 100 |
| `data/sync-timings/checks/` | The same for each balance check | The newest 100 |
| `data/sessions/` | One review session per account per sync, with its rows, their states and what each import of it wrote | Until the retention setting removes finished ones |
| `data/reconcile/` | The last balance check of each account, and its last reconcile | The last one |
| `data/sync-decisions.json` | The ledger: rows reconciled and rows ignored | All |

Only `data/logs/` and `data/sync-timings/` are free of bank rows. The sessions, the checks and
the ledger hold payees and amounts: read them on this machine, and do not paste them anywhere.

## Reading it

```bash
npm run logs -- failures          # the last warnings and errors, and what each code means
npm run logs -- recent 100        # the last records of any kind
npm run logs -- job <id>          # one sync or check: its records and its timings
npm run logs -- session <id>      # one review session: its counts, its imports and its sync's records
npm run logs -- trace <id>        # one operation, end to end; takes the reference a screen shows
npm run logs -- run [id]          # one server run (the newest without an id)
```

It reads and never writes, contacts nothing and prints no row. Run it from the checkout the app
runs from, or name that folder in `YNAB_SYNC_PROJECT_ROOT`. An id can be cut to 8 characters or
more, except a session's. `--json` prints the matching records alone, for `jq` or an agent. It
exits 0 when it found something, 1 when it did not and 2 for a wrong command.

The file is plain JSON lines, so `jq` works on it directly:

```bash
jq -c 'select(.level == "error") | [.ts, .event, .error.code, .msg]' data/logs/events.jsonl
```

## How to investigate

With a reference from the screen ("reference 4bf92f35"), start with
`npm run logs -- trace 4bf92f35`: it lists the records of that one request. Without one, start with
`npm run logs -- failures`. Then `npm run logs -- run`, whose first record,
`server.started`, says which version, commit and configuration the failure happened on. An older
build than the code you read is a common reason for a puzzle.

### A sync or a balance check failed

1. In `failures`, find the line `[sync] account <id> (<provider>) failed [<type>]`. It carries
   `job=<id>`.
2. `npm run logs -- job <id>` shows the job from the click to the worker's exit, then where the
   time went.
3. `worker.account_failed` has the error itself, with its stack and causes. When the bank was the
   problem, `bank.fetch_failed` just before it has what the scraper said, in its own words, and
   `retryable` when the worker may sign in once more. When YNAB was, `ynab.call_failed` has the
   status, or `timeout` or `network` when YNAB did not answer. With `bank.no_account` in the job,
   the bank listed no account at that sign-in, so advice to change the account's number in
   `config/accounts.json` is beside the point: sync again first.
4. In the timings, look at the account's sign-in: a sign-in of about 30 seconds that then failed
   is the bank refusing or not answering, not the app.
5. The `<type>` says what to do. `blocked` means wait. `config` is something to put right on this
   machine first: the text says what, a file in `config/` or a review that is still waiting.
   `tokenExpired` is OneZero's token. `auth` is the bank refusing the sign-in, but it is also the
   type of every failure before the sign-in, YNAB being down included: with a
   `worker.setup_failed` record in the job, go by that. `network` is a bank that did not answer in
   time, `stale` is a retry of missing dates whose session has moved on, and `unknown` is anything else: read the error. The bank rules are in `AGENTS.md` under "Banks and their
   limits".
6. `worker.setup_failed` means no bank was contacted: its `stage` is `rules` (a file in
   `config/`) or `ynab`. Every account of the job then failed with that one error.

### A sync stopped in the middle

1. `npm run logs -- job <id>`, and look for how the worker ended: `worker.died` (its exit code or
   the signal that ended it), `worker.crashed` (an error nothing caught, with its stack),
   `worker.silent` (the server gave up waiting for it) or `worker.forced_exit` (it was told to stop
   and did not in time).
2. Find where it was: the same command names the steps with no end (`worker.step_started` records
   with no `worker.step_ended` of the same `spanId`). The last one is the step it died in. A killed worker leaves no timing report, so
   these records are all there is. The parts of a sign-in (`login.page`, `login.signin`,
   `login.download`) are known only once it is over, so they have an end and no start: a worker that
   died while signing in was in `fetch`.
3. `worker.signalled` says which signals the server sent. A `worker.died` with `SIGKILL` and no
   `worker.signalled` before it was ended by something else: the system, for want of memory, or a
   person.

### An import failed

1. `npm run logs -- session <id>` lists each import of the session: when it ran, how many rows
   YNAB created and updated, the code of each failure, and its trace. Look the code up in
   [Error codes](#error-codes). The text the review screen showed for a row is in the session file,
   under `importAttempts`, because it can name a payee. The log has the row's id and code.
2. In `failures`, look for `[import]` lines around the time, and for a `route.failed` or
   `route.refused` record of `POST /api/sessions/[id]/import`. A refusal with no `import.started`
   in its trace came before anything was sent. An `import.rows_failed` record has one reason and the rows it
   stopped, and a `ynab.call_failed` record in the same trace YNAB's status and its name for the refusal.
3. `import.started` with no `import.completed` in its trace is an import that did not finish.
   `import.accepted` has the ids YNAB had taken by then. In both that case and `import.not_saved`,
   those rows are in YNAB and the session file does not know it. Never import that session again:
   a row with no import id (a charge the bank still lists as pending) would be created twice. Sync
   the account, and the new session offers only what YNAB does not have.
4. In a session that was saved, a row still `approved` was not confirmed as imported, and Import can
   be pressed again: YNAB refuses an import id it has seen, and a row without one is held back when
   YNAB may have it (`IMPORT_ROW_HELD`).

### A reconcile failed, or did not finish

1. `npm run logs -- failures`: `route.refused` of `POST /api/reconcile/[accountId]` or
   `POST /api/reconcile/[accountId]/cleared` has the account and, in `reason`, the rule that refused it. Nothing was sent
   to YNAB.
2. `reconcile.unverified` means YNAB did not confirm every row. With `reconcile.completed` after it in the
   same trace, the account was read back and every row had landed. With `route.failed`, some had
   not, or the read-back failed too: its error and causes say which. Rows already changed stay so.
3. `reconcile.completed` and then `route.failed` is a change YNAB took whose record the app could not write:
   the rows are reconciled, and the app's "last reconciled" date is the old one.
4. `reconcile.file_unusable` is an account that shows no check, or no last reconcile, because its file under
   `data/reconcile/` cannot be used.

### 1Password or the OneZero phone code failed

1. `credentials.load_failed` has 1Password's own error, and `kind`: `read` (locked, not answered or
   not found), `parse` (the token item was read and its content is wrong), `config` (a mistake in
   `config/accounts.json`) or `unknown` (anything else, such as a vault or item name the app
   refuses).
2. `credentials.save_failed` means the token works until the app stops: it is in memory only.
3. A phone code that failed is a `route.failed` or `route.refused` record of
   `POST /api/onezero/otp/request` or `/verify`; its error or cause has OneZero's path and status.
   `onezero.exchange_failed` is a code that worked for one sync only.

### A row matched the wrong YNAB transaction

1. Open the session file on this machine. `matchedBy` lists, for each YNAB transaction a bank row
   was tied to, its id and the rule that did it.
2. Look the rule up under "Tier order" in [sync-logic.md](sync-logic.md), and compare the `date`,
   the `amount` and the import id of the two rows with it. A row that was reconciled once is also
   in the ledger.
3. `npm run logs -- session <id>` counts the matches by rule and shows the sync that made them. A
   session with no `matchedBy` had no match, or, when it has no `jobId` either, is from before the
   rule was recorded: then follow the tier order by hand.

A balance check matches again each time it is shown, so it names no rule.

### A bank row is missing

1. `npm run logs -- session <id>`: `totalFetched` is what the bank sent, and `matched`, `new`,
   `skipped` and `ignored` are where the rows went.
2. A fetched row that is not on the review screen is in the session's `skippedTransactions`, each
   with its reason, or in `ignoredRows`.
3. If `totalFetched` is itself too low, the row was lost before matching. Look at the sync's
   records: `bank.no_account` (the sign-in listed no account), `bank.rows_after_window` (rows
   dated after the last day asked for, left out on purpose), and a line "dropped N duplicate
   row(s)". With none of them, the bank did not send it: check the session's `fetchDateRange`.

The `rows` figure of a fetch step (the timing report, `worker.step_ended`) is not `totalFetched`: a
bill-basis card's window (Isracard, Amex, Visa Cal) that ends today keeps every row the bank
returns, for its balance check, so the figure can count rows outside the dates asked for, which the
sync never gets.

A bill a balance check does not know may be in a `bank.entries_dropped` record: the bank sent it
in a form the app could not read. A sync writes such a record too, for the check it saves beside its
session: a bill, an off-cycle debit, or a row left out of the check (no readable date, or dated
outside the window). The sync's own rows are not affected.

### A session or a page did not load

1. `npm run logs -- trace <reference>` shows the `route.failed` record of the read, with the error
   and its stack.
2. A `SyntaxError` there means the file the route reads is not whole JSON: for
   `/api/sessions/[id]`, `data/sessions/<session id>.json`. Move it out of `data/sessions/` and sync
   the account again; YNAB has every row that was imported.

### A session is missing from the list

In `failures`, find `session.file_skipped`: it names the file and what is wrong with it. While the
file is still valid JSON, `npm run logs -- session <id>` also shows the sync that wrote it; of a torn
file it cannot tell, so look for a `worker.started` record near the file's time and take its job. The
file is left as it is, and until it is repaired or moved no account can be reconciled (a
`route.refused` record of `POST /api/reconcile/[accountId]`). When it cannot be repaired, move it
out of `data/sessions/` and sync the account again. With no such record, look under History on the sessions page, where finished sessions
are, or for a `session.retention_completed` record: retention removes old ones.

### Learned names are not applied, or ignored rows came back

In `failures`, find `store.file_unusable`: it names the file (`payee-aliases.json` or
`sync-decisions.json`), what is wrong with it and the copy that was kept, if one was. A sync goes on
without the file, so its steps end well. `server.started` gives the state of the config files as it
was when the app started, not later.

### A sync did not start

In `failures`, find `route.refused` or `route.failed` of `POST /api/sync` (a balance check:
`POST /api/reconcile/check`). "Already running" carries the running job's id: follow that with
`npm run logs -- job <id>`.

A job with a `job.account_failed` record and no `job.started` was turned down before a worker was
started, such as a balance check of an account whose review is still waiting. The text says why.

### A screen crashed

- With a "Reference …" of 8 characters from 0-9 and a-f, the error was in the page:
  `npm run logs -- trace <reference>` shows its `browser.error` record. With any other reference it
  was on the server: in `failures`, find the `request.failed` record whose `digest` is that
  reference; it has the stack.
- A `browser.error` record has the error's class, the page and its `frames`, never the message.
  A frame `/_next/static/chunks/x.js:1:2345` is line 1, column 2345 of
  `web/.next/static/chunks/x.js` in the build that ran (`%5B` and `%5D` stand for `[` and `]`). The text around it is minified, but its
  property names and strings lead to the source file, and the column often is the property that was
  read. To print the place:
  `sed -n 1p web/.next/static/chunks/x.js | cut -c2300-2400`.
- Without a reference, the server did not get the report: it was down, or the error came from a
  browser extension. A `route.refused` record of `POST /api/client-errors` is a report the server did
  not accept: too many in a minute, or one from a page of an older build. Read the browser's console.

### A sync was not cancelled

`npm run logs -- job <id>` holds the cancel: a `route.completed` record of `POST /api/sync/cancel`
means the server answered it, whether the job was stopped or already over, and `route.refused` or
`route.failed` says why it did not. No record of that route means the request never arrived.
`job.cancel_requested` is the cancel reaching the job, `worker.signalled` the signal to its worker,
and `job.cancelled`, `job.completed` or `job.failed` how the job really ended. A cancel that
arrives while an account is being finished can leave that account's session behind, although the
job counts it as cancelled: `match.completed` after `worker.stopping` says so.

### Something else called the app

- `request.rejected` is a request the app turned away. `by` says where (`proxy`, before everything,
  or `route`, a route's own guard) and `reason` why: `host`, an address that is not this machine's;
  `another-site` or `another-origin`, a page that is not the app's. It can be the person's own
  browser on another page. The path and the caller are not recorded, because the caller chose them.
- A route's record with no `parentSpanId` came without a trace: from a program, such as an MCP
  server or `curl`, not from the app's page.

### The app was not running, or restarted

`npm run logs -- failures` shows `server.previous_run_unclean` when a run ended without its
`server.stopped`. `npm run logs -- run <previousBootId>` shows that run's last records.

## What is not recorded

Know these before you conclude that nothing happened:

- a read that succeeded (a GET answered below 400), because the sync screen polls;
- which rows matched and by which rule: the log has the counts (`match.completed`), the session
  file has each match;
- the text of a row's error in an import: the log has its code, the session file its text;
- the ids of the rows a reconcile commit marked: the log has the number;
- a failure the code passes over on purpose: a `silent-ok:` comment beside its `catch` says why;
- which budget, account or transaction a YNAB call was about, and what YNAB wrote in a refusal,
  because it can name a row. The screen shows it; the log has the status and YNAB's name for the
  refusal, such as `404.2 resource_not_found`;
- the message of an error in the page, and an error whose report did not reach the server;
- what an MCP server did, beyond its requests to the app;
- what the fallback scripts in `scripts/` did: they print, and write no log.

A `log.records_lost` record marks a place where records are missing. Messages Next.js prints
itself reach the terminal only.

## A record

```json
{
  "v": 1,
  "ts": "2026-12-22T10:00:00.000Z",
  "level": "error",
  "event": "request.failed",
  "msg": "[request] GET /session/[id] failed (render); reference 2786353142",
  "service": "server",
  "bootId": "00f067aa0ba902b7",
  "error": {
    "code": "REQUEST_UNHANDLED",
    "name": "TypeError",
    "message": "cannot read properties of undefined",
    "stack": "    at render (…)"
  },
  "attrs": { "method": "GET", "route": "/session/[id]", "routeType": "render" }
}
```

| Field | Meaning |
|---|---|
| `v` | The record format's version. A reader passes over a version it does not know |
| `ts` | When, in UTC |
| `level` | `error`, `warn` or `info` |
| `event` | What kind of thing happened: a name from [Events](#events) |
| `msg` | One line for a person |
| `service` | `server`, or `worker` for a record or a line of the sync worker |
| `bootId` | One server run |
| `traceId`, `spanId`, `parentSpanId` | The operation, and the step in it ([Traces](#traces)) |
| `jobId` | A sync or check job |
| `sessionId` | A review session |
| `accountId` | A YNAB account's id, never its name |
| `provider` | A bank or card company, by its key |
| `durationMs` | How long it took |
| `error` | `code` from [Error codes](#error-codes), `name`, `message`, `stack`, the system's own `errno`, and up to three `causes` |
| `attrs` | The event's own details, only the ones it declares |

Everything after `bootId` is there only when it is known. The same record more than five times in
a minute is written five times; one `log.repeated` record then counts the rest. For a route's record
and a page's error the limit is 300, so that a reference on the screen leads to its record.

## Levels

- `error`: something failed and a person has to act.
- `warn`: something was degraded, retried or fell back, and the work went on.
- `info`: a change of state worth knowing later.

The catalogue fixes an event's level, so the same event is never an error in one place and a
warning in another. A few events are written to the file only, not to the terminal, because they are
many or say again what another line says: `route.completed`, `request.rejected`, the worker's steps
and each YNAB call that worked, for example.

## Traces

A trace is one operation from its start to its end. Its ids have the W3C Trace Context form (32
and 16 lower-case hex digits), so they can travel in a `traceparent` header. `runWithTrace`
(`src/sync/trace-context.ts`) starts one, and every record logged inside it, across awaits and
timers, carries its ids with no parameter passed. The server's start is one trace.

Each request is one too. The page starts it (`apiFetch`, `web/src/lib/api-fetch.ts`) and sends it as
`traceparent`; the route continues it (`observeRoute`, `web/src/lib/observed-route.ts`) and answers
with its id in `x-trace-id`. A route's record without a `parentSpanId` is of a request that brought no
trace. The reference a failure shows on the screen is that id's first 8
characters.

A sync or a check belongs to the trace of the click that started it, to its end. The server hands
the worker its place in the trace (`traceparent` in the job), and each step of the worker is a span:
`worker.step_started` and `worker.step_ended` share a `spanId`, and a step's `parentSpanId` is the
step it is part of. A YNAB call has the `spanId` of the step it was made for. A cancel is a request
of its own, so its records are in another trace; the job id ties them.

The worker holds no handle on the log. It prints each record on its standard error as one line that
starts with `@log `, and the server checks the line (an event the worker may write, at its own
level, with a known code) before it writes it, under the job's own ids. A line that fails the check
is kept as text, a `worker.stderr` record. Never on standard output: a line there counts as progress
and marks a OneZero token as used.

## What a record may never hold

A payee, a memo, a bank description, an amount, a balance, a request body, a row or a credential.
Eight things keep it so:

1. An event declares its attributes, and an undeclared one is dropped.
   `src/sync/log-events.test.ts` refuses an attribute named like bank content.
2. An error is written as its name, message, stack and causes. Any other object is written only
   as its type.
3. Every text is redacted when it is queued and again when it is written, before it becomes JSON.
   An id is redacted only when all of it is a known secret, because a short one can occur inside an
   id by chance. Only a UUID or hex of an id's length counts as an id; anything else is redacted
   as text.
4. Control characters are written as visible escapes.
5. The piece of a file that Node quotes when it is not valid JSON is left out.
6. What YNAB wrote after its status in an error is left out. So are an address's query, which can
   hold an account number, and what the scraper library quotes of a request and its answer when it
   could not parse the answer (`redactForLog`, `src/sync/log-record.ts`).
7. The path of your home folder is written as `~`, so a login value that is a part of your user
   name does not show as a gap in it.
8. An error in the page is reported without its message, and the server rebuilds the report from
   strict patterns (`web/src/lib/client-error-report.ts`).

A message can still name a YNAB account, a 1Password item or a session. A text from a bank can
hold what the bank put there. So treat the log as private: read it before you share any of it.

## Adding an event or a code

1. Add the event to `src/sync/log-events.ts`: its name (`area.what_happened`), level, meaning and
   attributes.
2. For a failure, add a code to `src/sync/error-codes.ts`: what it means, the usual cause and what
   to check. A code names what failed, never who or how much, and never changes its meaning.
3. Log it with `logEvent` from `src/sync/log-file.ts`; in the worker, with the `log` it is handed
   (`SyncJobDeps.log`), and mark the event `worker: true`. A caught value goes in `error`, and does
   not compile without a `code`.
4. Test that the failure writes the record.
5. Run `npm run test:sync -- src/ci/observability-docs.test.ts`. It prints the rows the two
   tables below must hold.

A module the server and the worker share uses `logEvent` in both: in the worker it prints the record
for the server to write (`logAsWorker`), as long as the event is marked `worker: true`.

## A failure that is caught

Every `catch`, `.catch(…)` and second argument of `.then(…)` in the code that ships does one of these
on every path: it throws, logs, prints (in a command), answers an error or `{ ok: false }`, shows it
on the screen, or hands the caught error on. The one path that needs no words is a file that is not
there (`ENOENT`). `src/ci/silent-failure.test.ts` reads them all and names the line of one that does
not.

A failure that really needs no record says why beside the `catch`:

```ts
} catch {
  // silent-ok: the loader runs next and says what is wrong with the file.
  return undefined;
}
```

The reason says who does know, or why nobody has to. If all that would be seen is a missing row, an
empty list or an old value, it is not a reason: log it. The guard cannot see three things, so a
reviewer looks for them: a function that takes the error and drops it, a second quiet path in a
`catch` that already gives a reason, and a branch that gives up with no error at all. It also takes
a call by its name (`logEvent`, `log`, `warn`, `reject` and the others in `ACTS`), so a function that
takes one of those names must really tell.

## Events

| Event | Level | Meaning | Attributes |
|---|---|---|---|
| `log.repeated` | warn | The same record came again and again; the repeats were counted, not written. | `of`, `count` |
| `log.records_lost` | warn | Records were lost here: the queue was full, or the file could not be written. | `count`, `since`, `reason` |
| `log.unreadable` | warn | The log of earlier runs could not be read when the server started. | none |
| `log.no_file` | error | The server found no place for its log, so its terminal is the only one. | none |
| `worker.stderr` | info | One line of the sync worker's error output, with its job id. | none |
| `job.started` | info | A sync or a balance check started, with its worker about to be spawned. | `kind`, `accounts`, `providers` |
| `job.completed` | info | A job reached its end; the accounts that failed have records of their own. | `kind`, `synced`, `failed` |
| `job.cancelled` | info | A job ended because a person cancelled it. | `kind`, `synced`, `failed` |
| `job.failed` | error | A job as a whole failed: it could not start, or its worker did not finish. | `kind`, `errorType`, `synced`, `failed` |
| `job.account_failed` | warn | One account of a job failed, with the text the screen shows for it. | `errorType` |
| `job.cancel_requested` | info | A person asked for a running job to stop. | `workerRunning` |
| `worker.spawned` | info | The server started a worker process for a job. | `pid` |
| `worker.spawn_failed` | error | The worker process could not be started, or could not be given its job. | `stage` |
| `worker.exited` | info | A worker process ended after its job was over. | `pid`, `exitCode`, `signal` |
| `worker.died` | error | A worker process ended before its job was over. | `pid`, `exitCode`, `signal` |
| `worker.silent` | error | A worker reported nothing for too long and was stopped. | `limitMs` |
| `worker.signalled` | info | The server sent a signal to a worker, or to a browser it left behind. | `target`, `pid`, `signal`, `delivered` |
| `worker.output_unusable` | error | A line the worker reported could not be used; its content is never logged. | `why` |
| `worker.leftover_kept` | warn | A worker's temporary browser folder could not be removed. | none |
| `worker.started` | info | The worker process read its job and is starting on it. | `pid`, `node`, `kind`, `accounts` |
| `worker.step_started` | info | The worker began a step. With no step_ended beside it, the worker ended inside it. | `step`, `login`, `window`, `waitsOnUser`, `reason` |
| `worker.step_ended` | info | A step of the worker ended: how, and after how long. | `step`, `login`, `window`, `waitsOnUser`, `reason`, `outcome`, `rows`, `loginSubmitted`, `loginMatchesSaved`, `loginStatus` |
| `worker.stopping` | warn | The worker was told to stop, or the server that started it is gone. | `reason` |
| `worker.forced_exit` | warn | The worker did not reach the end of its step in time after it was told to stop. | `graceMs` |
| `worker.crashed` | error | An error nothing caught ended the worker. | `origin` |
| `worker.lane_failed` | error | An error outside any account ended one bank's turn; the other banks went on. | none |
| `worker.setup_failed` | error | The worker could not begin: a rules file or the first reads from YNAB failed. | `stage` |
| `worker.account_failed` | warn | Why an account failed, as the worker caught it: the stack and the causes. | `errorType` |
| `worker.history_unreadable` | warn | Results of earlier sign-ins could not be read, so a sign-in may not be repeated. | none |
| `worker.check_not_saved` | warn | A sync saved no balance check for an account; the sync itself was not changed. | none |
| `session.superseded_close_failed` | warn | Closing an older open session of the same account failed after a sync. | none |
| `bank.fetch_failed` | warn | A bank's sign-in or download failed, in the scraper's own words. | `scraperError`, `errorType`, `login`, `retryable` |
| `bank.no_account` | warn | A sign-in worked but the bank returned no account, so no row was read. | `login`, `window` |
| `bank.rows_after_window` | info | Rows dated after the last day asked for were left out, as they should be. | `count` |
| `bank.entries_dropped` | warn | Something the bank sent could not be read: an entry, or a part of one, was passed over. | `what`, `count` |
| `match.completed` | info | How an account's rows were matched to YNAB, counted by the rule that matched them. | `rules`, `fetched`, `new`, `matched`, `pending`, `ignored`, `skipped` |
| `import.started` | info | An import is about to write to YNAB. With no import.completed after it, it did not end. | `creates`, `updates` |
| `import.accepted` | info | YNAB took these rows of an import (its ids), or was found to hold them (change: confirmed). | `change`, `ids` |
| `import.rows_failed` | warn | Rows were not imported, all for the same reason. Written before the session is saved. | `rows`, `rowIds` |
| `import.completed` | info | An import ended and its session file is saved. | `status`, `created`, `updated`, `duplicates`, `failed` |
| `import.not_saved` | error | YNAB has, or may have, rows of an import that its session file does not show. | `created`, `updated`, `unanswered` |
| `import.capture_unrecorded` | warn | A session could not note whether its ledger entries were saved. | none |
| `reconcile.started` | info | Rows of an account are about to be marked in YNAB. A commit's ids are left out: it can be thousands. | `change`, `rows`, `ids` |
| `reconcile.unverified` | warn | YNAB did not confirm every row of a change, so the account is read back. | `change` |
| `reconcile.completed` | info | Every row of a change is confirmed in YNAB. The app's own record is written next. | `change`, `rows` |
| `reconcile.file_unusable` | warn | An account's stored balance check or reconcile record is there but cannot be used. | `file`, `problem` |
| `reconcile.lists_kept` | warn | A balance check could not be compared with YNAB again: it is shown as stored, or as not compared when a sync saved it. | none |
| `store.file_unusable` | error | One of the app's own files could not be read or used, in whole or in part. | `file`, `problem`, `kept` |
| `store.snapshot_failed` | warn | The daily copy of a store could not be made before a write. The write went ahead. | `file` |
| `session.file_skipped` | error | A review session is left out of every screen, because its file could not be used. | `problem` |
| `session.retention_started` | info | Old finished sessions are about to be removed, as the retention setting asks. | `count`, `days` |
| `session.retention_completed` | info | Old finished sessions were removed. | `count` |
| `session.retention_passed_over` | warn | Retention left session files alone, because their name is not the id inside them. | `count` |
| `session.retention_failed` | error | An old finished session, or all of them, could not be removed. | none |
| `store.capture_failed` | error | What a finished review teaches the app was not saved to its store. | `store` |
| `ynab.call` | info | YNAB answered a request. The path has its ids left out. | `method`, `path`, `status` |
| `ynab.call_failed` | warn | A request to YNAB was refused, failed or was not answered. | `method`, `path`, `status`, `outcome`, `refusal` |
| `ynab.rate_limited` | warn | YNAB asked the app to wait (429). The request is sent once more after the wait. | `method`, `path`, `waitMs` |
| `server.started` | info | The server started: what runs, on what, with which configuration. | `version`, `build`, `commit`, `builtAt`, `node`, `platform`, `pid`, `demo`, `budgetIdConfigured`, `configFiles` |
| `server.stopped` | info | The server ended in the normal way. | `exitCode`, `uptimeMs` |
| `server.previous_run_unclean` | warn | The run before this one never wrote server.stopped: it crashed, was killed, or still runs. | `previousBootId`, `lastSeen`, `pid`, `pidInUse` |
| `server.uncaught` | error | An error nothing caught reached the process. Next keeps the server running. | `origin` |
| `server.start_refused` | error | A demo server ended at once, because its folder or addresses are not those of a demo. | none |
| `demo.started` | info | The server runs in demo mode, on invented data. | none |
| `demo.network_report` | info | A demo server ended and had asked for no address off this machine. | none |
| `demo.network_refused` | error | A demo server asked for an address off this machine, and the guard refused it. | `count` |
| `config.value_ignored` | warn | A setting has a value the app cannot use, so another one is used. | `name` |
| `config.file_open` | warn | A private file can be read by other users of this computer. | `file` |
| `config.unusable` | error | A configuration file could not be used when the server started. | `file` |
| `credentials.loaded` | info | The logins were read from 1Password, at start or from the credentials screen. | `bankItems` |
| `credentials.load_failed` | error | The logins could not be read from 1Password, at start or from the credentials screen. | `kind` |
| `credentials.saved` | info | A OneZero login's token or phone was saved to 1Password. | none |
| `credentials.save_failed` | error | A OneZero login's token or phone is in memory only: 1Password did not take it. | none |
| `onezero.token_saved` | info | A phone code was accepted and its token is in use. | `reusable`, `persisted` |
| `onezero.exchange_failed` | warn | The long-lived token could not be had, so a token good for one sync is used. | none |
| `request.failed` | error | A page or a route failed outside its own error handling. | `method`, `route`, `routeType`, `renderSource`, `digest` |
| `browser.error` | error | An error nothing caught in the app's page. Its message is never sent. | `kind`, `name`, `page`, `frames` |
| `request.rejected` | warn | A request was turned away before its route did anything: it named another host or came from another site. | `reason`, `method`, `by` |
| `route.completed` | info | An API route did what it was asked to. Only for a request that changes something. | `method`, `route`, `status` |
| `route.refused` | warn | An API route refused a request on purpose (a 4xx); the error says why. | `method`, `route`, `status`, `reason` |
| `route.failed` | error | An API route could not do what it was asked to (a 5xx). | `method`, `route`, `status`, `reason` |
| `notification.failed` | warn | A notification could not be posted (to a browser tab or via osascript). | `kind` |

## Error codes

| Code | Meaning | Usual cause | Check |
|---|---|---|---|
| `CREDENTIALS_LOAD_FAILED` | The app has no 1Password credentials. | 1Password was locked, the prompt was not answered, or a login is not where config/accounts.json says. | Run npm run doctor, then retry from the credentials screen. |
| `CREDENTIALS_SAVE_FAILED` | The OneZero token or phone could not be saved to 1Password. | 1Password was locked, the prompt was not answered, or two items share the title. | Read the error, unlock 1Password and press Retry save before the app is stopped. |
| `ONEZERO_EXCHANGE_FAILED` | OneZero took the phone code but gave no long-lived token. | OneZero did not answer, or refused the login: its email or password may be wrong. | Read the path and status in the error; the next sync works, the one after needs a code. |
| `REQUEST_UNHANDLED` | A page or a route failed outside its own error handling. | A defect: a handler threw past its catch, or a page could not render. | Match the record's digest with the reference on the error screen, then read the stack. |
| `REQUEST_INVALID` | A route refused a request it could not use. | A page of an older build is still open, or another program called the route. | Reload the page. The error text says which part of the request was wrong. |
| `REQUEST_FORBIDDEN` | A request was not addressed to this machine, or was not the app's own. | The app was opened by another name than localhost, or a page of another site or port called it. | Open the app at http://localhost with its port. The record's reason says which check refused. |
| `REQUEST_NOT_FOUND` | A route was asked for something that is not there. | A session file or a row was removed, or the page follows a job of a server that restarted. | Look for a server.started record just before it, and for the file in data/sessions. |
| `REQUEST_CONFLICT` | A route refused a request because of the state things are in. | Something changed since the page loaded: a job is running, a session is finished, a check is stale. | Read the error text, and the reason or job the record names, then reload the page. |
| `REQUEST_NOTICE_PENDING` | A route needs YNAB's third-party notice to be acknowledged first. | The notice was never acknowledged on this machine, or its text has changed. | Open the app and acknowledge the notice. |
| `REQUEST_TOO_SOON` | A route refused a request that came too soon after another one. | A second OneZero phone call was asked for at once, or a page reports in a loop. | Wait a minute and try again. |
| `REQUEST_FAILED` | A route could not do what it was asked to. | YNAB or the disk failed, a file in data/ is damaged, or a defect: the error says which. | Read the error and its stack, then the other records of the same trace. |
| `UPSTREAM_FAILED` | A service the app called refused, failed or did not confirm. | YNAB or OneZero was down, slow, or refused the request. | Read the error text, then the records of the same trace just before it. |
| `SERVER_STOPPED_UNCLEANLY` | The previous server run ended without its stop record. | It crashed, was killed, its terminal was closed, or the machine lost power. With pidInUse true it may still be running. | Read that run's last records: npm run logs -- run, with the record's previousBootId. |
| `UNCAUGHT_ERROR` | An error or a rejected promise that no code caught. | A defect: a promise nobody awaited, or a callback that threw. | Read the stack for the first frame in this repository, and handle the failure there. |
| `BROWSER_ERROR` | An error nothing caught in the app's page. | A defect in a screen, or a page of an older build left open after an update. | Open the first of the record's frames under web/.next/static at that line and column. |
| `CONFIG_FILE_UNUSABLE` | A file in config/ is there but could not be used. | A typing mistake: the file is not valid JSON or breaks its schema. | The message names the file and the place; its .example.json file shows the format. |
| `JOB_FAILED` | A sync or a balance check failed as a whole. | A file in config/ or the credentials could not be used, or the worker ended early. | Read the error text, then the other records of the same job: npm run logs -- job. |
| `JOB_ACCOUNT_FAILED` | One account of a job failed. Any other account of the job goes on. | The bank refused or did not answer; the errorType says which kind it was. | Read that account's worker.account_failed record, and bank.fetch_failed if there is one. |
| `SIGN_IN_REFUSED` | The bank did not accept an account's sign-in. | A wrong or expired password, or a sign-in step nobody finished. | Sign in on the bank's website with the login saved in 1Password. |
| `BANK_BLOCKED` | A bank's bot protection or rate limit refused the app. | Several syncs in a short time from this internet connection. | Count the recent sign-ins to that bank: npm run logs -- failures. |
| `CARD_COMPANY_BLOCKED` | Isracard or Amex blocked the app. | Their block is by internet address, after several recent syncs, and lasts days. | Count the recent sign-ins to them: npm run logs -- failures. |
| `BOT_CHECK_UNANSWERED` | A bank's Cloudflare check was not completed in the browser window. | The "verify you are human" box was not ticked in time. | Watch the Chromium window during the next sync. |
| `CHROME_MISSING` | The Chrome that bank sign-ins use is not installed. | A fresh install, or a scraper update that pins another Chrome. | Run npm run doctor. |
| `ONEZERO_TOKEN_EXPIRED` | OneZero no longer accepts the saved token. | A sign-in on the OneZero phone app, or the token was revoked. | Refresh the token on the sync screen. |
| `BANK_UNREACHABLE` | A bank's site or service did not answer in time. | The internet connection, or trouble on the bank's side. | Read bank.fetch_failed of the same job. |
| `ACCOUNT_SETUP_NEEDED` | An account needs a change here before it can be synced or checked. | A file in config/ needs a fix, or a waiting review has to be finished. | Read the message: it says what to change. npm run doctor checks the config files. |
| `RETRY_OUT_OF_DATE` | A retry of missing dates was refused: its partly synced session has moved on. | The review was finished, or a newer sync replaced it, in another tab. | Open the review: it shows what still waits. |
| `WORKER_SPAWN_FAILED` | The server could not start the sync worker or hand it its job. | The install is incomplete, or the worker ended before it read its job. | Run npm install, then read the worker lines of the same job. |
| `WORKER_DIED` | The worker process ended before it reported the end of its job. | It crashed (an exitCode), or something killed it (a signal; SIGKILL can be a machine out of memory). | Find the job's last worker.step_started with no worker.step_ended: it ended there. |
| `WORKER_SILENT` | The worker reported nothing for too long, so the server stopped it. | A browser window waited for a person who did not answer, or a page hung. | Find the job's last worker.step_started with no worker.step_ended: it hung there. |
| `WORKER_OUTPUT_UNUSABLE` | The server could not use a line the worker reported. | A library printed to the output that carries the events, or a defect in an event. | Read the why of the record, then the worker records just before it. |
| `WORKER_LEFTOVER_KEPT` | A worker's temporary browser folder is still there. | A browser was still writing to it, or its permissions changed. | Close any leftover Chrome for Testing, then delete the folder the error names. |
| `WORKER_CRASHED` | An error nothing caught ended the worker. | A defect, or a failure of the machine such as a closed pipe or a full disk. | Read the stack for the first frame in this repository. |
| `WORKER_LANE_FAILED` | One bank's accounts stopped part way, outside any single account. | A defect in how the worker orders sign-ins and pauses. | Read the stack. Accounts of that bank with no account_failed record never ran. |
| `WORKER_SETUP_FAILED` | The worker stopped before any sign-in. | A rules file in config/ could not be used, or YNAB refused or did not answer. | Read the error, then the ynab.call_failed records of the same job. |
| `ACCOUNT_FAILED` | An account's sync or check stopped on an error. | The bank failed, YNAB failed, or a defect: the stack says where. | Read the stack, and the job's bank.fetch_failed record for the same account. |
| `LOGIN_HISTORY_UNREADABLE` | The results of earlier sign-ins could not be read. | data/sync-timings or a file in it is damaged or belongs to another user. | Look at the files and permissions of data/sync-timings. |
| `CHECK_NOT_SAVED` | A sync saved no balance check for an account. | data/reconcile cannot be written, YNAB gave no cleared balance, the bank listed no account or gave no balance, or a defect. | Read the message and any error. The earlier check stays; checking the balance again replaces it. |
| `BANK_FETCH_FAILED` | The bank's site or service did not let the app sign in or download. | A wrong password, a block, a page that changed, or a bank that is down. | Read scraperError and the text; AGENTS.md has what each bank does. |
| `BANK_NO_ACCOUNT` | The bank accepted the sign-in and listed no account. | The login has no active account or card, or the bank changed its answer. | Sign in to the bank's site with the same login and see what it lists. |
| `BANK_ENTRIES_DROPPED` | The bank sent something the app could not read, so it was passed over. | A date or a sum in a form the app does not know. | Read what it names. If a bill, or the day of a row, is missing, compare it with the bank and look at the parser. |
| `YNAB_CALL_FAILED` | A request to YNAB did not succeed. | YNAB was down, slow or out of reach, or refused the request. | outcome and status say which: 401 is the token, 429 the hourly limit, 5xx is YNAB. |
| `YNAB_RATE_LIMITED` | YNAB's limit of requests an hour was reached. | Many syncs or checks in one hour, or another app with the same token. | Count the ynab.call records of the last hour; wait for the hour to pass. |
| `IMPORT_ROW_REFUSED` | The app's own check stopped a row before it was sent to YNAB. | No category, a category its amount may not have, or a payee that names a transfer. | Read the error of the row in the session's importAttempts, then fix the row in review. |
| `IMPORT_ROW_UNBUILDABLE` | The app could not build the request for a row that passed its checks. | A defect: the approval rule let through a row the request cannot describe. | Read the error of the row in the session's importAttempts, then src/sync/ynab-payloads.ts. |
| `IMPORT_ROW_HELD` | A row was held back because an earlier, unanswered import may have created it. | YNAB did not answer that import, and the row has no import id to compare by. | Sync the account again: the new sync offers the row only if YNAB does not have it. |
| `IMPORT_ROW_UNCONFIRMED` | YNAB knows a row, and the app could not read back whether it is still there. | YNAB failed on the read after an earlier import it did not answer. | Import again once YNAB answers; the row is still approved. |
| `IMPORT_CREATE_REFUSED` | YNAB refused the new rows, so none of them was created. | A category or a payee was deleted in YNAB since the sync, or the token was refused. | Read the error in the session's importAttempts and the status of ynab.call_failed. |
| `IMPORT_CREATE_UNANSWERED` | YNAB gave no clear answer to the new rows, so it may have created them. | A timeout, a lost connection, or an error at YNAB. | Import again: a row with an import id is never created twice, the others are held back. |
| `IMPORT_UPDATE_FAILED` | An update of a pending row failed, or could not be confirmed. | The transaction was deleted in YNAB, or YNAB failed or did not answer. | Look at the row in YNAB. import.accepted lists the updates YNAB took. |
| `IMPORT_SPLIT_NOT_APPLIED` | YNAB accepted an update but did not split the transaction. | The transaction is an occurrence of a scheduled one, which YNAB does not split. | Split it in YNAB directly. |
| `IMPORT_NOT_SAVED` | An import wrote to YNAB, or may have, and its session file could not be saved. | The disk is full, or data/sessions cannot be written. | Never import this session again: sync the account. import.accepted of the trace has the ids. |
| `RECONCILE_UNVERIFIED` | YNAB did not confirm that every row of a reconcile change landed. | YNAB refused the request, did not answer, or left a row as it was. | With a reconcile.completed after it, the read-back found every row; else route.failed says why. |
| `RECONCILE_FILE_UNUSABLE` | A file under data/reconcile could not be read, so the account shows none. | Its permissions, a hand edit, or a file that a newer version of the app wrote. | Open the file of that account; checking the balance again replaces a stored check. |
| `RECONCILE_LISTS_KEPT` | A balance check could not be compared with YNAB as it is now. | YNAB did not answer, or refused the read. | Read the error, then reload the page; until then the check is shown as stored, or as not compared when a sync saved it. |
| `SESSION_NOT_SAVED` | A small change to a session file could not be saved. | The disk is full, or data/sessions cannot be written. | Check free space and the permissions of data/sessions. |
| `STORE_CAPTURE_FAILED` | The learned payees or the ledger of decisions did not get what a review decided. | The store file could not be read or written. | Read the error. Closing the session again retries the ledger, never the payees. |
| `LOG_UNREADABLE` | The server could not read its own earlier log. | data/logs or a file in it belongs to another user, or is a symbolic link. | Look at the owner and permissions of data/logs; the error names the file. |
| `LOG_RECORDS_LOST` | Records are missing from the log at this point. | The disk was full, data/logs could not be written, or a flood filled the queue. | Check free space and the permissions of data/logs; the count is on the record. |
| `LOG_NO_FILE` | The server could not find the project folder, so it writes no log file. | It was started from outside the project. | Start the app with npm run app from the project folder. |
| `STORE_FILE_UNUSABLE` | One of the app's own files under data/ or config/ cannot be read, or not all of it. | It was edited by hand, a newer version wrote it, or it cannot be read. | Read the message: it names the file, what is wrong and, if one was kept, where the copy is. |
| `STORE_SNAPSHOT_FAILED` | A store was written without its daily copy. | The disk is full, or the backups folder beside the store cannot be written. | Check free space and the permissions of the backups folder. |
| `SESSION_FILE_SKIPPED` | A file in data/sessions cannot be read as a session, so no screen shows it. | It was edited by hand, a newer version wrote it, or it cannot be read. | Read the message: it names the file. Its rows wait there until it can be read. |
| `SESSION_NAME_MISMATCH` | A session file does not have the name its id asks for, so retention keeps it. | The file was copied or renamed by hand. | Compare the names in data/sessions with the id inside each file. |
| `SESSION_RETENTION_FAILED` | Finished sessions that are past the retention setting are still there. | data/sessions cannot be read or written. | Check the permissions of data/sessions; the next import or start tries again. |
| `CONFIG_VALUE_IGNORED` | A setting in the environment has a value the app cannot use. | A typing error in .env, or a value outside the allowed range. | Read the message: it names the setting and what is used instead. |
| `CONFIG_FILE_OPEN` | A file that holds a private key can be read by other users of this computer. | It was copied without tightening its permissions. | Run the chmod command the message gives. |
| `DEMO_START_REFUSED` | A server in demo mode did not start, to keep the demo away from real data. | Demo mode was switched on by hand and not by npm run demo. | Start the demo with npm run demo, and remove YNAB_SYNC_DEMO from the environment. |
| `DEMO_NETWORK_REFUSED` | Something in the demo tried to reach the network, which the demo never does. | A demo path runs code that is meant for a real sync. | Read the message: it names the addresses. No connection was made. |
| `MACOS_NOTIFICATION_FAILED` | The server could not post a macOS notification via osascript. | osascript exited with an error or timed out. | Read the error in the log; macOS notifications can be toggled off on the dashboard. |
| `TAB_NOTIFICATION_FAILED` | The server could not push a notification to an open browser tab stream. | The tab SSE stream closed or threw while the server was writing an event. | Read the error in the log; the tab reconnects on reload. |
