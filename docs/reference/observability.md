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
- [Events](#events)
- [Error codes](#error-codes)

## What is on disk

| Where | What | Kept |
|---|---|---|
| `data/logs/events.jsonl` | The server's records and the sync worker's error output, one JSON record per line. Copies are numbered from `.1`, the newest | 10 files of 5 MB |
| `data/sync-timings/` | One report per sync: each account, sign-in, pause and step, with its length | The newest 100 |
| `data/sync-timings/checks/` | The same for each balance check | The newest 100 |
| `data/sessions/` | One review session per account per sync, with its rows and their states | Until the retention setting removes finished ones |
| `data/reconcile/` | The last balance check of each account, and its last reconcile | The last one |
| `data/sync-decisions.json` | The ledger: rows reconciled and rows ignored | All |

Only `data/logs/` and `data/sync-timings/` are free of bank rows. The sessions, the checks and
the ledger hold payees and amounts: read them on this machine, and do not paste them anywhere.

## Reading it

```bash
npm run logs -- failures          # the last warnings and errors, and what each code means
npm run logs -- recent 100        # the last records of any kind
npm run logs -- job <id>          # one sync or check: its records and its timings
npm run logs -- session <id>      # one review session: its counts and its records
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
2. `npm run logs -- job <id>` shows the job's start, every line the worker printed, each
   account's failure and the job's end, then where the time went.
3. In the timings, look at the account's sign-in: a sign-in of about 30 seconds that then failed
   is the bank refusing or not answering, not the app.
4. The `<type>` says what to do. `blocked` means wait. `config` names a file in `config/`.
   `tokenExpired` is OneZero's token. The bank rules are in `AGENTS.md` under "Banks and their
   limits".
5. "exited unexpectedly" means the worker process died: its last `worker` lines are the nearest
   thing to a cause.

### An import failed

1. The review screen names each row that failed and why. Those reasons are not in the log.
2. In `failures`, look for `[import]` lines around the time, and for a `route.failed` or
   `route.refused` record of `POST /api/sessions/[id]/import`. `route.completed` with no failure
   beside it means the import route answered normally.
3. `npm run logs -- session <id>` counts the session's rows by state. A row still `approved` was
   not confirmed as imported; importing again is safe, because YNAB refuses an import id it has
   seen.

### A row matched the wrong YNAB transaction

The log does not name the tier that matched. Open the session file on this machine and compare
the row's `date`, `amount` and import id with the YNAB transaction, following the tier order in
[sync-logic.md](sync-logic.md). A row that was reconciled once is also in the ledger.

### A bank row is missing

1. `npm run logs -- session <id>`: `totalFetched` is what the bank sent, and `matched`, `new`,
   `skipped` and `ignored` are where the rows went.
2. A fetched row that is not on the review screen is in the session's `skippedTransactions`, each
   with its reason, or in `ignoredRows`.
3. If `totalFetched` is itself too low, the bank did not send the row: check the session's
   `fetchDateRange`.

### A session or a page did not load

1. `npm run logs -- trace <reference>` shows the `route.failed` record of the read, with the error
   and its stack.
2. A `SyntaxError` there means the file the route reads is not whole JSON: for
   `/api/sessions/[id]`, `data/sessions/<session id>.json`. Move it out of `data/sessions/` and sync
   the account again; YNAB has every row that was imported.

### A sync did not start

In `failures`, find `route.refused` or `route.failed` of `POST /api/sync` (a balance check:
`POST /api/reconcile/check`). "Already running" carries the running job's id: follow that with
`npm run logs -- job <id>`.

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
  browser extension. Read the browser's console.

### A sync was not cancelled

`npm run logs -- job <id>` holds the cancel: a `route.completed` record of `POST /api/sync/cancel`
means the server answered it, whether the job was stopped or already over, and `route.refused` or
`route.failed` says why it did not. No record of that route means the request never arrived. The
job's last record says how the job really ended.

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
- which tier matched a row, and each call to the YNAB API, retries included;
- the message of an error in the page, and an error whose report did not reach the server;
- what an MCP server did, beyond its requests to the app;
- the trace of a sync past its start: the job is followed by its job id.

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
| `service` | `server`, or `worker` for a line the sync worker printed |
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
many: `route.completed` and `request.rejected`.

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

## What a record may never hold

A payee, a memo, a bank description, an amount, a balance, a request body, a row or a credential.
Six things keep it so:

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
6. An error in the page is reported without its message, and the server rebuilds the report from
   strict patterns (`web/src/lib/client-error-report.ts`).

A message can still name a YNAB account, a 1Password item or a session. A text from a bank can
hold what the bank put there. So treat the log as private: read it before you share any of it.

## Adding an event or a code

1. Add the event to `src/sync/log-events.ts`: its name (`area.what_happened`), level, meaning and
   attributes.
2. For a failure, add a code to `src/sync/error-codes.ts`: what it means, the usual cause and what
   to check. A code names what failed, never who or how much, and never changes its meaning.
3. Log it with `logEvent` from `src/sync/log-file.ts`. A caught value goes in `error`, and does
   not compile without a `code`.
4. Test that the failure writes the record.
5. Run `npm run test:sync -- src/ci/observability-docs.test.ts`. It prints the rows the two
   tables below must hold.

`logServer` is the older helper. It writes a `log.message` record with only a text, so new code
does not use it.

## Events

| Event | Level | Meaning | Attributes |
|---|---|---|---|
| `log.message` | any | A line from the old helper, logServer: its text is all there is. | none |
| `log.repeated` | warn | The same record came again and again; the repeats were counted, not written. | `of`, `count` |
| `log.records_lost` | warn | Records were lost here: the queue was full, or the file could not be written. | `count`, `since`, `reason` |
| `log.unreadable` | warn | The log of earlier runs could not be read when the server started. | none |
| `worker.stderr` | info | One line of the sync worker's error output, with its job id. | none |
| `server.started` | info | The server started: what runs, on what, with which configuration. | `version`, `build`, `commit`, `builtAt`, `node`, `platform`, `pid`, `demo`, `budgetIdConfigured`, `configFiles` |
| `server.stopped` | info | The server ended in the normal way. | `exitCode`, `uptimeMs` |
| `server.previous_run_unclean` | warn | The run before this one never wrote server.stopped: it crashed, was killed, or still runs. | `previousBootId`, `lastSeen`, `pid`, `pidInUse` |
| `server.uncaught` | error | An error nothing caught reached the process. Next keeps the server running. | `origin` |
| `config.unusable` | error | A configuration file could not be used when the server started. | `file` |
| `credentials.loaded` | info | The credentials note was read at start. | `bankItems` |
| `credentials.load_failed` | error | The credentials note could not be read at start. | none |
| `request.failed` | error | A page or a route failed outside its own error handling. | `method`, `route`, `routeType`, `renderSource`, `digest` |
| `browser.error` | error | An error nothing caught in the app's page. Its message is never sent. | `kind`, `name`, `page`, `frames` |
| `request.rejected` | warn | A request was turned away before its route did anything: it named another host or came from another site. | `reason`, `method`, `by` |
| `route.completed` | info | An API route did what it was asked to. Only for a request that changes something. | `method`, `route`, `status` |
| `route.refused` | warn | An API route refused a request on purpose (a 4xx); the error says why. | `method`, `route`, `status`, `reason` |
| `route.failed` | error | An API route could not do what it was asked to (a 5xx). | `method`, `route`, `status`, `reason` |

## Error codes

| Code | Meaning | Usual cause | Check |
|---|---|---|---|
| `UNCODED` | A failure logged through the old helper, which has no code yet. | The call site still uses logServer and has not moved to logEvent. | Read the message and the stack; give the call site a code when you fix it. |
| `CREDENTIALS_LOAD_FAILED` | The server started without its 1Password credentials. | 1Password was locked, the prompt was not answered, or the note is missing. | Run npm run doctor, then retry from the credentials screen. |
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
| `LOG_UNREADABLE` | The server could not read its own earlier log. | data/logs or a file in it belongs to another user, or is a symbolic link. | Look at the owner and permissions of data/logs; the error names the file. |
| `LOG_RECORDS_LOST` | Records are missing from the log at this point. | The disk was full, data/logs could not be written, or a flood filled the queue. | Check free space and the permissions of data/logs; the count is on the record. |
