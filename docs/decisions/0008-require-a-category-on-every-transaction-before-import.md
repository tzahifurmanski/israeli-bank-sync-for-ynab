# 8. Require a category on every transaction before import

- **Status:** Amended by [#24](0024-remove-ai-entirely-and-retire-the-legacy-per-account.md), [#25](0025-model-ynab-split-transactions-as-a-first-class-row-type.md)
- **Date:** 2026-02-06
- **Area:** Import and YNAB
- **Original title:** Mandatory Category Assignment (PR #9, 2026-02-06)
- **Since then:** Still enforced. A split and a transfer are the two cases with no single category ([#25](0025-model-ynab-split-transactions-as-a-first-class-row-type.md)), and the part about Claude suggesting categories went with the AI ([#24](0024-remove-ai-entirely-and-retire-the-legacy-per-account.md)).

**Decision:** Every transaction must have a category_id before import

**Rationale:**
- Uncategorized transactions in YNAB require manual work after import
- Better UX: review categories during sync rather than hunting for uncategorized items later
- Claude can suggest categories based on payee history, provider category, and business name
- User approves all categories in a single review step

**Implementation:**
- `toYnabTransactions()` requires `CategorizedTransaction[]` with mandatory `categoryId`
- `buildPayeeCategoryMap()` builds payee→category mapping from YNAB history
- Hybrid approach: recent transactions for matching + payee API for unknown payees
