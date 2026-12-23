# 174. Record what each import and reconcile wrote to YNAB

- **Status:** Active
- **Date:** 2026-12-23
- **Area:** Credentials and security
- **Amends:** [#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md), [#170](0170-log-json-records-with-event-names-error-codes-and-traces.md)

**Context.** After [#173](0173-log-the-sync-worker-s-steps-failures-ynab-calls-and-matching-rules.md) the log could follow a sync to the review screen. What happened next, the part that changes the budget, was the least recorded:

- **An import.** Its answer said how many rows YNAB took and why the others failed, and was shown once. The ids YNAB gave the new rows were dropped. When the session file could not be saved after YNAB had accepted the rows, nothing said which rows those were.
- **A reconcile.** A line gave the number of rows, not the account. When YNAB did not confirm the change, the log had a summary, and when the read-back failed too, its error was lost.
- **1Password and the phone code.** A failed unlock from the credentials screen and a failed save of the OneZero token both answered 200 and logged nothing. A refused phone code logged the app's sentence without OneZero's status.
- **Files.** A sessions folder that could not be read passed for an empty one, so every review seemed finished. The reconcile gate reads the same list to refuse an account with a waiting review, so it would have let it through. A stored check or reconcile record that could not be read passed for one that was never made.

**Decision.**

1. **The session file keeps every import attempt** in `importAttempts`: when, its trace, the ids YNAB created and updated, and each failed row with a code and the text the person was shown. It is written in the same locked save as the rows. The field is optional, so the session schema stays at version 1.
2. **The log gets the ids as soon as YNAB accepts them**, before the session is saved: a batch of new rows at once, each update as it is taken, and a row an earlier attempt had created when the read-back finds it. If that save fails, the log is where they are, and `import.not_saved` says so.
3. **The log gets a failed row's code and id, never its text**, which can name a payee or a category. It is written before the save too, one record for each reason. What was thrown is logged beside the code when it came from a call to YNAB. The errors that a pending row's body can raise name the row by its YNAB id, with no description and no amount.
4. **A reconcile is logged when it starts, when YNAB does not confirm it and when every row is confirmed**, with the account, and the row ids of a change to listed rows. [#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md) allowed counts only, with a fixed summary of the error; what was thrown is now logged, and the log takes YNAB's text out of it. The last record comes before the app writes its own record, so a change that YNAB took is known even when that write fails.
5. **An answer built from a caught error keeps it as its cause**, for the log alone (`ApiError`'s `cause`).
6. **The credentials module logs its own loads and saves**, whoever asked for them, so the server's start no longer does it for one caller.
7. **Only a missing file is "nothing there".** A sessions folder that cannot be listed is an error. A check or a record that cannot be used still shows as none, because a person can check again, and is logged.

**Alternatives considered.**

- **The attempts in the log only.** The log is rotated, and the session file is what a person opens to ask what became of a row.
- **The attempts in a file of their own.** A second write after YNAB accepted the rows is one more thing that can fail there.
- **The text of each row's error in the log.** It names payees. The code says what to do, and the file has the text.
- **The ids of every reconciled row.** A commit can cover thousands, and YNAB shows which rows are reconciled. A change to listed rows (at most 200) logs its ids.
- **An unreadable check as an error on the page.** One damaged file would hide every account's balance.

**Consequences.** The log now holds the ids of YNAB transactions. They mean nothing without access to the budget, but they are one more reason to treat the log as private. A new way for a row to fail needs a code. A session file grows a little with each attempt.
