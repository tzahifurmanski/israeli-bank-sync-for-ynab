# 71. A finished review and an imported row cannot be edited

- **Status:** Amended by [#125](0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md), [#134](0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md)
- **Date:** 2026-10-06
- **Area:** Web app and review
- **Since then:** [#125](0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md) removes old finished sessions when the owner switches retention on. Un-ignore (point 8) stays allowed on every finished session still on disk; a removed session's ignored rows are held, with Un-ignore, by the next session that fetches them again. [#134](0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md) closes the two follow-ups left open here: `/session/[id]` renders a finished session, and an imported row anywhere, read-only; a repeat close re-runs its capture only when the session does not record that it went through (`ledgerCaptured`). Un-ignore on a finished session now releases the ledger entry without moving the row back into that session.

**Context.** Only two routes looked at a session's status: import refused a finished session, and close was a no-op on one. The three routes that edit rows did not look (YNA-152, found 2026-10-05; widened by the 2026-10-06 review):

- **A finished session could be rewritten.** `PATCH …/transaction/[rowId]` and `PATCH …/transaction/bulk` changed rows of an `imported` or `closed` session.
- **A client could mark a row `imported`.** `sanitizeRowUpdate` accepted every review status. A row set to `imported` with no YNAB write behind it is recorded by the ledger capture as reconciled, and is then never offered again.
- **Bulk actions changed imported rows in a partly imported session.** "Skip selected" checked only the row id, so it turned imported rows into skipped ones, and the next capture wrote ignore entries for rows that are in YNAB. "Approve selected" sent them again.
- **The row PATCH validated against a copy read before the lock.** A concurrent edit, import or close could make that validation stale.
- **The server never checked a newly assigned category against the session's own category list.** The rule "never use a hidden category" was held by the picker only.
- **No size limits** on client text or on the number of split lines or row ids.

The app's own screens do not send most of these requests. They matter as a second line of defence: the ledger and the alias store learn from rows marked `imported`, and the import route's refusal of a second import assumes the row states it wrote are final.

**Decision.**
1. **A finished session is immutable.** The row PATCH and the bulk route answer 409 "This review is finished" when `isSessionDone(session.status)`. The check runs inside `mutateSession`, on the session the lock just read.
2. **An imported row is immutable, even while its session is still open.** The row PATCH answers 409. Every bulk predicate skips it, and the bulk `updated` count counts only rows whose status changed. The browser's optimistic bulk update skips it too, so the screen matches the server.
3. **A client may set a row to `pending`, `approved` or `skipped` only.** `imported` is written by the import route alone.
4. **All row validation runs inside the lock.** `applyRowPatch` in `web/src/lib/row-patch.ts` is the one place: finished session, missing row, imported row, the income-only policy, the category check, the split rules, then `composeRowUpdate`.
5. **A newly assigned category must be one the picker could offer**: an id in the session's own snapshot minus YNAB's unassignable internals (`selectableCategories`, the set `CategoryPicker` renders). A patch that leaves the row's category or its existing split lines alone is never rejected by this check, and an empty snapshot checks nothing.
6. **Client text has limits, and a value over its limit is rejected, never cut short**: payee 200 characters, memo 500, category name 200, any id 64, 50 split lines, 5,000 row ids in a bulk call. A silently shortened payee or memo would be written to YNAB looking deliberate.
7. **The browser shows the server's reason.** A refused edit reverts the row and shows the server's own sentence. The income-only message is the exception: it quotes a category name the client sent, so the generic wording is used for it.
8. **Un-ignore stays allowed on a finished session.** The restore route is not guarded. Releasing the ledger entry is the only way to undo an ignore once its session is done, and a guard would strand it.

**Alternatives considered.**
- Guard the restore route too, as the ticket first asked. Rejected after tracing the screens: `/sessions` lists finished sessions, and "Ignored (N)" with Un-ignore is offered there. See point 8.
- Truncate over-long text. Rejected: see point 6.
- Skip the capture when close is called on an already closed session, to stop a repeat call re-adding an ignore the user has since released from a newer session. Not done: a capture that failed is swallowed and the status flips anyway, so the repeat call is the only way to record it again. The gap is narrow (it needs a direct or retried call on an old session) and is tracked separately.
- Make the single-session page read-only for a finished session. Not done here; tracked separately. Until then a click there is refused with the reason shown.

**Consequences.**
- A row edit that arrives while an import holds the lock runs after it, finds the session finished and gets 409. Before, it was applied to the finished session. The scenario that proved the edit was not lost now proves it is refused, which is the same evidence that it waited for the lock.
- After an import in which some rows failed, the review screen reloads its sessions from the server, so rows that did import read `imported` at once.
- Any new route that changes a row must go through `applyRowPatch` or call `assertSessionOpen` and skip imported rows itself. `row-patch.ts` is the place to add a rule that every row edit must obey.
- The text limits were chosen to be no tighter than YNAB's own limits on payee and memo length as recalled at the time; they were not measured against the live API. If a real value is ever refused here, measure YNAB's limit before raising ours.
