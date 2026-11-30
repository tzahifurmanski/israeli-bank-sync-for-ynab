# 11. Auto-import checking-account transfers and review the rest in a session

- **Status:** Superseded by [#20](0020-classify-rows-with-config-driven-provider-rules-always.md)
- **Date:** 2026-02-08
- **Area:** Import and YNAB
- **Original title:** Checking Account Split: Transfers vs Session (2026-02-08)
- **Since then:** Nothing is imported without review any more. Transfers are classified by provider rules and shown in the review like any other row ([#20](0020-classify-rows-with-config-driven-provider-rules-always.md)).

**Decision:** For checking accounts, auto-import transfers directly and route remaining transactions to a session for web GUI review.

**Rationale:**
- Checking accounts are dominated by inter-account transfers (CC payments, inter-bank)
- Transfers need `payee_id` (not `payee_name`), so they bypass normal categorization
- Regular transactions (bank fees, interest, refunds) need manual category assignment
- Splitting keeps the review session small and focused

**Implementation:**
- `classifyTransfer()` pattern-matches Hebrew descriptions to target accounts
- Positive amounts from transfer-pattern payees = refunds, not transfers
- Amount thresholds disambiguate targets (e.g., >500 ILS = CC payment, ≤500 = cash)
