# 57. Remember reconciled rows in a ledger instead of marking them cleared

- **Status:** Amended by [#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md), [#43](0043-record-the-bank-amount-in-ledger-entries-clear.md), [#47](0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md), [#69](0069-never-write-a-new-store-over-one-that-could-not-be-loaded.md), [#104](0104-a-pending-charge-s-reconciliation-releases-its-row-once-the-charge-posts.md)
- **Date:** 2026-07-25
- **Area:** Sync and matching
- **Amends:** [#4](0004-match-transactions-by-import-id-then-date-and-exact.md)
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 36 and not written down at the time. This record is assembled from the sources listed at the end.
- **Since then:** The key changed and the schema went to 3 ([#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md)), entries gained the bank amount as a tie-break ([#43](0043-record-the-bank-amount-in-ledger-entries-clear.md)), and the ledger also records ignored rows ([#47](0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md)). A ledger that cannot be loaded is no longer overwritten by the next capture: it is moved aside or the capture fails, and the file is snapshotted once a day ([#69](0069-never-write-a-new-store-over-one-that-could-not-be-loaded.md)). A reconciliation keyed without a bank identifier stops reserving its row once that bank row is missing from a fetch, because a card company re-issues a pending charge under a new key when it posts it ([#104](0104-a-pending-charge-s-reconciliation-releases-its-row-once-the-charge-posts.md)).

**Context.** A pending YNAB row that the app updates is still uncleared afterwards and still has no import id, because the YNAB API refuses to set an import id on an existing transaction. So the app kept seeing it as pending and offered the same row again on every sync, forever. Reproduced from two session files of one card account.

**Decision.** `data/sync-decisions.json` records each reconciled pair: this bank row became that YNAB row. `matchTransactions` consults it as a tier of its own, right after the import-id tier. A recorded pair counts as matched, and its YNAB row cannot be claimed by a different bank row. The logic is pure, in `src/sync/sync-decisions.ts`; file access is separate, in `src/sync/sync-decisions-io.ts`, because the matcher is also bundled for the browser.

**Alternatives considered.** Marking the updated row cleared was rejected as "not the fix". YNAB ignores amount changes on a split, and the row that exposed the bug was a split whose YNAB amount differed from the bank's. Once cleared, it "would have dropped out of the pending tiers, missed the exact-amount cleared tier, and been re-imported as a **duplicate**".

**Consequences.**
- Entries are written after the session file is safely saved, and are dropped after a year.
- To have a row offered again, delete its entry. Never edit an entry by hand.
- Later decisions changed the key and raised the schema to 3 ([#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md)), added the bank amount as a tie-break ([#43](0043-record-the-bank-amount-in-ledger-entries-clear.md)), and added a list of ignored rows ([#47](0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md)).
- Since [#43](0043-record-the-bank-amount-in-ledger-entries-clear.md) the import also marks a row cleared when it then reads bank truth. That is in addition to the ledger entry, not a replacement for it.
- The file is the only copy of this history and it is not backed up. See YNA-123.

**Sources.** `docs/STATUS.md`, entry "Stuck reviews & recurring pending updates" (2026-07-25); `docs/reference/sync-logic.md`, section "Ledger"; `src/sync/sync-decisions.ts`, header comment; commit `94f6a8b`.
