# 4. Match transactions by import id, then date and exact amount

- **Status:** Amended by [#31](0031-make-the-provider-a-required-option-of-the-import-id.md), [#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md), [#43](0043-record-the-bank-amount-in-ledger-entries-clear.md), [#48](0048-match-bank-rows-that-ynab-merged-into-a-scheduled.md), [#57](0057-remember-reconciled-rows-in-a-ledger-instead-of-marking.md), [#64](0064-match-a-rule-classified-transfer-to-its-pending.md)
- **Date:** 2026-02-05
- **Area:** Sync and matching
- **Original title:** Transaction Matching by Date + Amount
- **Since then:** The matcher has grown to ten tiers. Later decisions made the provider a required input ([#31](0031-make-the-provider-a-required-option-of-the-import-id.md)), put the date and amount in the import id ([#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md)), and added the ledger ([#57](0057-remember-reconciled-rows-in-a-ledger-instead-of-marking.md), [#43](0043-record-the-bank-amount-in-ledger-entries-clear.md)), the transfer-placeholder tier ([#64](0064-match-a-rule-classified-transfer-to-its-pending.md)) and the schedule-merge tier ([#48](0048-match-bank-rows-that-ynab-merged-into-a-scheduled.md)).

**Decision:** Match existing transactions by import_id first, then date (±1 day) and amount (exact)

**Rationale:**
- Existing YNAB transactions have no import_id (manually entered)
- Payee names differ between provider and YNAB (user renames them)
- Date can vary by 1-2 days due to timezone handling
- Amount is reliable (exact match in milliunits)

**Trade-offs:**
- May miss duplicates if dates differ by >1 day
- Could false-match if same amount on adjacent days (rare)
