# 10. Never suggest or use hidden or archived categories

- **Status:** Active
- **Date:** 2026-02-06
- **Area:** Import and YNAB
- **Original title:** Hidden Category Avoidance (2026-02-06)

**Decision:** Never suggest or use hidden/archived YNAB categories

**Rationale:**
- YNAB API returns hidden categories alongside active ones
- Assigning to hidden categories causes confusion in YNAB UI
- Must filter by `hidden` and `deleted` flags before suggesting
