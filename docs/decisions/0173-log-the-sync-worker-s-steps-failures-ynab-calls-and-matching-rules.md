# 173. Log the sync worker's steps, failures, YNAB calls and matching rules

- **Status:** Amended by [#176](0176-act-on-every-caught-failure-or-say-why-it-is-quiet.md)
- **Date:** 2026-12-22
- **Area:** Credentials and security
- **Amends:** [#170](0170-log-json-records-with-event-names-error-codes-and-traces.md)
- **Since then:** [#176](0176-act-on-every-caught-failure-or-say-why-it-is-quiet.md) lets a module that the server and the worker share log through `logEvent` in both.

**Context.** After [#170](0170-log-json-records-with-event-names-error-codes-and-traces.md) and [#172](0172-take-error-reports-from-the-app-s-pages-without-their-message.md) the log could follow a click to the start of a sync and no further. The sync itself runs in a separate process, and what that process knew was mostly lost:

- **The cause of a failure.** The screen's message is written for a person. The scraper's own words, the stack and the cause behind it were dropped where the message was made.
- **A killed worker.** Its timing report is written at the end, so a worker that died left nothing about where it was.
- **An empty answer.** A sign-in that listed no account ended as "0 rows", a bill the app could not read vanished from a check, and when the banks of one job broke in two places only the first error came out.
- **YNAB.** Whether a call was slow, refused or repeated after a rate limit was written nowhere.
- **A wrong match.** Ten rules can tie a bank row to a YNAB transaction, and nothing said which one had.

**Decision.**

1. **The worker is a step of the click's trace.** The job it is handed carries a `traceparent`. Every record about the job, from the server or the worker, is in that trace and has the job's id.
2. **The worker's records travel on its standard error**, one line each behind a prefix. The server writes them, after checking each: an event marked as one the worker may write, at the catalogue's level, with a known code. The server sets the run, the job and the trace itself. A line that fails the check is kept as text.
3. **Each timed step is logged as it opens and as it ends**, as a span. A step with no end is where a killed worker was. The timing report is as it was.
4. **A failure is logged where it is known in full**: the thrown error or the scraper's raw text, beside the message the person reads. So is each thing that used to pass without a word: no account in a sign-in, unreadable bills, rows left out by date, a sign-in history that could not be read, each bank that stopped.
   The scraper library quotes addresses and whole answers in some of its errors. The log's writer leaves out an address's query, which can hold an account number, and the quoted request and answer. It also writes the home folder's path as `~`: a login value can be a part of the user name in it, and masked there it would show as a gap that names it.
5. **The YNAB client reports each request** to an observer: the method, the path with its ids replaced, the status, the time and the wait after a rate limit. Never an id, a query, a body or YNAB's own error text, which can name a row; of a refusal, only YNAB's name for it, such as `404.2 resource_not_found`. The same text is inside the error the client throws, so the log's writer leaves it out of every record. The screen still shows it. An answer that is not JSON is now one fixed message, because the parser's quotes the answer.
6. **The matcher names the rule behind each match.** The log gets the counts. The session file, which holds the rows anyway, gets each match, with the ids of the job and the trace that wrote it. The fields are optional, so the session schema stays at version 1.

**Alternatives considered.**

- **Records on standard output, beside the events.** Any line there tells the watchdog that the worker makes progress and marks a OneZero token as used. A log line must do neither.
- **The worker opening the log file.** Two processes would rotate and write one file. #125 gave it one writer, and that stands.
- **Trusting the worker's records as they come.** A scraper library, or a page it opened, can print on the same stream. Without the check it could write any record it liked.
- **The rule on each matched pair.** Every caller compares those pairs. A list beside them changes none.
- **The rule of each row in the log.** It would need the row's id beside it, and the session file already holds both.

**Consequences.** A sync adds a few hundred records, most of them steps and YNAB calls that worked, which are written to the file and not to the terminal. A step or a failure added to the worker is logged through the `log` it is handed, with an event marked `worker: true`. The summary of times that the worker printed after each run is now one line, because `npm run logs -- job` prints the table from the report.
