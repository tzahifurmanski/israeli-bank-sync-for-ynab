# 172. Take error reports from the app's pages, without their message

- **Status:** Active
- **Date:** 2026-12-22
- **Area:** Credentials and security
- **Amends:** [#170](0170-log-json-records-with-event-names-error-codes-and-traces.md)

**Context.** [#170](0170-log-json-records-with-event-names-error-codes-and-traces.md) gave the log its records, codes and traces, but three kinds of failure still left nothing in it:

- **An error in the browser.** A crashed screen reached only the browser's console, which nobody keeps. The rule was that no route takes logs from a page, because an error's message can quote a payee, an amount or a memo.
- **A request the app refused on purpose**, such as a 400, a 409 or a foreign origin. The person saw a message; the log held nothing.
- **A cancel that failed.** The sync screen said "Sync cancelled" before the server had answered, and ignored an answer that said otherwise.

And nothing tied what a person saw on the screen to a record.

**Decision.**

1. **One record per request.** `observeRoute` wraps every route handler, after the origin guard. It writes one record for each write and for each answer of 400 or more, with the route's pattern, the status, the length and, for a failure, a code. A successful read is not recorded: the sync screen polls. A refusal before a route is one record too, holding nothing the caller chose.
2. **A trace starts in the page.** `apiFetch` is the only way a page calls the app. It sends a `traceparent`, and the answer carries the trace in the `x-trace-id` header.
3. **A failure on the screen names a reference**: the first eight characters of that trace, which `npm run logs -- trace` takes. A refusal the server worded explains itself and shows none.
4. **`POST /api/client-errors` takes an error nothing caught**, as a closed shape: the error's class name, the page's pattern without its id, and places in the app's own code. **Never the message.** The page does not send it, and the server rebuilds the report from strict patterns, so one sent anyway is dropped. A report is at most 8 KB, and the server takes 30 a minute.
5. **An error screen shows a reference only once the server has the report**, so its reference leads to a record. For that, a route's record and a page's error are written up to 300 times a minute before the log counts repeats, not five.
6. **A cancel says how it ended**: cancelled, already over, or not confirmed.

**Rejected.**

- **Sending the message, redacted.** Redaction knows the credentials. It does not know a payee.
- **The trace id in the error body.** The page made the id, so it knows it, and every error shape in `docs/openapi.yaml` would have changed. The header serves other callers.
- **The error code on the screen.** A code means nothing without its table; the reference leads to the record, which has the code.
- **A browser error service.** Nothing leaves the machine.

**Consequences.** A browser error in the log has its places but not its words, so finding the cause means opening the built file at that line and column. A caller on this machine that passes the origin check can write false reports, up to the limit; they hold no text of its choosing beyond a class name and a file path.
