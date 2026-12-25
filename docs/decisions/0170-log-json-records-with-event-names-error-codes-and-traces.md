# 170. Log JSON records with event names, error codes and traces

- **Status:** Amended by [#172](0172-take-error-reports-from-the-app-s-pages-without-their-message.md), [#173](0173-log-the-sync-worker-s-steps-failures-ynab-calls-and-matching-rules.md), [#174](0174-record-what-each-import-and-reconcile-wrote-to-ynab.md), [#176](0176-act-on-every-caught-failure-or-say-why-it-is-quiet.md)
- **Date:** 2026-12-22
- **Area:** Credentials and security
- **Amends:** [#90](0090-time-every-sync-run-and-measure-speed-changes-against-a-baseline.md), [#125](0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md)
- **Since then:** [#172](0172-take-error-reports-from-the-app-s-pages-without-their-message.md) records every failed request and takes error reports from the app's pages, without their message. [#173](0173-log-the-sync-worker-s-steps-failures-ynab-calls-and-matching-rules.md) carries the trace into the sync worker and logs its steps, its failures, each YNAB call and the rule behind each match. [#174](0174-record-what-each-import-and-reconcile-wrote-to-ynab.md) records what each import and reconcile wrote to YNAB, and stops a sessions folder, a check or a reconcile record that cannot be read passing for one that is not there. [#176](0176-act-on-every-caught-failure-or-say-why-it-is-quiet.md) removes the older helper and holds every caught failure to act or to say why it is quiet.

**Context.** [#125](0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md) gave the app a log file, so a failure could be read after its terminal was closed. An audit of what that file can answer, made for a person or an AI session that has to explain a failure later, found:

- **Lines were text.** Nothing said what kind of failure a line was, so a search meant knowing the wording.
- **Little tied lines together.** A sync's job id was the only id, and it was in neither the session nor the screen. The timing reports ([#90](0090-time-every-sync-run-and-measure-speed-changes-against-a-baseline.md)) knew the job id, but nothing joined them with the log.
- **The run itself was unknown.** The log did not say which build or configuration it came from, whether the run before it had crashed, or that an error had reached nobody: Next.js prints an uncaught error to the terminal and keeps the server running.
- **Losses were silent.** Lines dropped by a full queue or a failed write left no mark in the file, and a line repeated thousands of times could push everything else out of five files of 1 MB.
- **Reading it took knowledge.** What to look at for a failed sync, a wrong match or a missing row was written nowhere.

The maintainer set one boundary: the app does not troubleshoot itself. It records, and a person starts an investigation, alone or with an AI session, from the files.

**Decision.**

1. **One JSON record per line**, in `data/logs/events.jsonl`, through the same one writer, with the same permissions and the same refusal of links. The terminal still shows text. Ten files of 5 MB are kept.
2. **An event catalogue** (`src/sync/log-events.ts`): each event has a name, a fixed level, a meaning and the attributes it may carry. An unknown one does not compile, and an undeclared attribute is dropped when the record is written. A test refuses an attribute named like a payee, a memo, an amount or a balance, so [#125](0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md)'s rule on content no longer rests on each call site.
3. **An error-code catalogue** (`src/sync/error-codes.ts`): what each code means, its usual cause and what to check. A caught value cannot be logged through `logEvent` without a code.
4. **Traces.** `src/sync/trace-context.ts` holds the current trace in an `AsyncLocalStorage`, so no function gains a parameter. The ids have the W3C form, so they can cross a process or an HTTP request.
5. **The texts are redacted before they become JSON, an id only when all of it is a secret.** A secret with a quote or a newline in it is written escaped in JSON, where a search for its value misses it. A short numeric secret can occur by chance inside a random id, and masking it there would break the join. So only a UUID, or hex of an id's length with a letter in it, is taken for an id. Sixteen digits are not: they may be a card number.
6. **The log says what it lost.** Dropped and unwritten records are counted in a `log.records_lost` record, and repeats in a `log.repeated` one.
7. **The run is recorded.** The start names the version, commit, Node, the state of each config file and whether a budget is configured. The exit is recorded, a start after a run without one says so, and so is an error nothing caught.
8. **`npm run logs` reads it back**, joined with the timing reports and a session's counts. It is a command, not a screen or a route: no route serves the log.
9. **The reference is held to the code.** `docs/reference/observability.md` describes the record and how to investigate, and a test keeps its tables equal to the catalogues.

**Rejected.**

- **OpenTelemetry's packages and a collector.** They bring many dependencies and a service to run, for one person's machine, and an exporter is a door out of it. The ids keep the standard's form, so an export can be added without changing a record.
- **An MCP server, or a screen, for the log.** The investigator reads files on the same machine already. A new reader would be a new way for the log's content to leave it.
- **Moving the timing reports into the log.** The retry guard and the benchmark read them; they stay as they are and are joined by job id.
- **Changing every call site at once.** `logServer` stays as an adapter that writes a `log.message` record with the code `UNCODED`, so the call sites can move one area at a time.

**Consequences.** A log from an older build stays in `data/logs/ynab-sync.log`, which nothing reads or removes. `log.message` records carry no event to search for until their call sites move. A record that names a pattern, not a value, is less telling on its own; the ids lead to the session, which stays the one place with the rows.
