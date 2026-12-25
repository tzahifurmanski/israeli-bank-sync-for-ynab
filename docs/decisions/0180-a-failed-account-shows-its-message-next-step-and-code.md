# 180. A failed account shows its message, next step and code

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Web app and review

**Context.** A failed account on the sync screen showed a short chip with the full message in a
tooltip, which cannot be read on touch or copied. What to do next was only in the README and in
`npm run logs -- failures`.

**Decision.**

- Under each failed account the screen shows the message as text, one "What to do" line, the error
  code and the job's id with a copy control, and the row's Retry or Refresh token. A failure of the
  whole job says this once, in its banner.
- The line is the `todo` of the code's entry in `src/sync/error-codes.ts`. `accountFailureCode`
  (`src/sync/failure-code.ts`) picks the code from the failure's type and the app's own message
  texts, and can only return a code that has a `todo`.
- The server logs the same code on `job.account_failed`, so a code the user quotes is in the log.
  `JOB_ACCOUNT_FAILED` keeps its meaning and is the code when nothing more is known.
- The status route passes every message through `redactForLog`, not `redact` alone.
- The YNAB client names a network failure as YNAB's ("YNAB API could not be reached: …"): Node's
  "fetch failed" reads like the bank's.

**Alternatives considered.** A next step per `SyncErrorType` alone: a YNAB failure at setup is
typed `auth`, so it would tell the user to fix a bank password. A new `SyncErrorType` per case:
the type also decides the Retry button, which does not change here. Showing one generic code: its
entry could not say what to do.
