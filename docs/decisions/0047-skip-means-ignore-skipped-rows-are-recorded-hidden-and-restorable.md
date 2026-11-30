# 47. Skip means ignore: skipped rows are recorded, hidden, and restorable

- **Status:** Amended by [#128](0128-hold-back-unanswered-creates-without-an-import-id-ignore-duplicate-ids.md), [#134](0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md)
- **Date:** 2026-09-30
- **Area:** Web app and review
- **Original title:** Skip means Ignore: a skipped row is recorded and held out of later reviews, visible and restorable (2026-09-30)
- **Amends:** [#57](0057-remember-reconciled-rows-in-a-ledger-instead-of-marking.md), [#58](0058-a-closed-status-ends-a-review-finished-means-imported-or-closed.md)
- **Since then:** A row the import marked `skipped` because YNAB refused a duplicate import id IS recorded as an ignore now, with `reason: 'duplicate_import_id'`, and review and the "Ignored" group say why ([#128](0128-hold-back-unanswered-creates-without-an-import-id-ignore-duplicate-ids.md)). Since [#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md) such a row is nearly always one deleted in YNAB, which came back on every sync. Un-ignore in a finished review releases the ledger entry and drops the row from its "Ignored" group without moving it back into that review; the next sync offers it ([#134](0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md)).

**Context.** The owner kept seeing the same rows on `VISA - 7103 (A)` after several syncs, although they had triaged them. One of them was a ₪0 waived card fee they had skipped every time. Since PR #44 (2026-07-30), Skip recorded nothing ("skip = not now"). That made Skip and leaving a row untriaged behave identically, because both came back on the next sync. The owner's intent was different: **Skip = "I don't want this row at all"**, and "not now" = leave it untriaged and Finish review.

**Decision.**
- The decisions ledger gains an optional `ignored` list: account + `providerKey` + bank amount, plus the YNAB row for a pending-side skip. It stays under **schema 3, with no bump**, because `loadDecisionStore` accepts an exact version only and a bump would drop every reconciliation.
- The import and close routes record each row the **user** Skipped (`ignoresForSession`), after the durable session write and best-effort, like the reconciliations.
- The next sync builds such rows as usual, then holds them in `session.ignoredRows`. They are not in `newTransactions`/`pendingUpdates`, so no counter, tab, import path or dashboard count sees them. `run-account-sync`'s progress counts exclude them through the same `isIgnoredBankRow`.
- Review shows a collapsed **"Ignored (N)"** group with **Un-ignore** (`POST /api/sessions/[id]/ignored/[rowId]/restore`). It drops the ledger entry first, then moves the row back through the pure `withIgnoredRowRestored`, which the client store also uses.
- The ✕ is labelled "Ignore". Finish review now states the two outcomes separately.

**Why this doesn't re-create PR #44's problem.**
- #44 dropped dismissals because dismissed rows were often ones the matcher had failed to recognise, and hiding them buried real mismatches. Here nothing is buried. Ignored rows stay listed and one click restores them.
- The bank amount is part of the key, so a row the bank restates is offered again.
- A pending-side ignore never suppresses the same bank row offered as new.
- A row the import marked `skipped` because YNAB refused a duplicate import id is flagged `duplicateImportId` and is never ignored: that skip was the import's, not the user's.
- Separately, the matcher bug that made one of the owner's rows recur is fixed at its source (#48), not papered over by ignoring it.

**Consequences.**
- Skips from reviews finished before this change were never recorded, so those rows come back once more.
- A Skip inside a review that is never finished records nothing.
- To un-ignore by hand, delete the entry from `data/sync-decisions.json` (`ignored`).
- Ignores are pruned after a year, like reconciliations.
