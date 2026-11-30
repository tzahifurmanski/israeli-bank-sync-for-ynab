# 7. Create new transactions uncleared and unapproved

- **Status:** Amended by [#62](0062-create-new-rows-cleared-and-unapproved.md)
- **Date:** 2026-02-05
- **Area:** Import and YNAB
- **Original title:** Transactions Created as Uncleared/Unapproved
- **Since then:** New rows are created cleared. They are still created unapproved ([#62](0062-create-new-rows-cleared-and-unapproved.md)).

**Decision:** New transactions are `cleared: "uncleared"` and `approved: false`

**Rationale:**
- User must review before categorizing
- Prevents accidental budget impacts
- Matches YNAB import behavior
- Easy to filter and review in YNAB app
