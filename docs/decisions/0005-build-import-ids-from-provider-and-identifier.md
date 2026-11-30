# 5. Build import ids from provider and identifier

- **Status:** Superseded by [#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md)
- **Date:** 2026-02-05
- **Area:** Sync and matching
- **Original title:** Import ID Format
- **Since then:** The id now also carries the date and the amount ([#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md)). The format below is still matched and never written.

**Decision:** `ys:{provider}:{identifier}`

**Rationale:**
- `ys` prefix identifies ynab-sync transactions
- Provider namespace prevents collisions
- Uses provider's unique identifier
- Fits YNAB's 36 character limit
