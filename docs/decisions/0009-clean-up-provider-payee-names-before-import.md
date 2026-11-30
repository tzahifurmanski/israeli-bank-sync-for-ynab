# 9. Clean up provider payee names before import

- **Status:** Active
- **Date:** 2026-02-06
- **Area:** Import and YNAB
- **Original title:** Payee Name Cleanup on Import (2026-02-06)

**Decision:** Clean up provider payee names to match YNAB conventions

**Rationale:**
- Provider names include location suffixes ("פוקס באר שבע" vs "פוקס")
- Provider uses Hebrew while YNAB may use English (or vice versa)
- YNAB auto-matches payee names to existing payees (exact only)
- Sending clean names ensures proper payee grouping in YNAB

**Rules:**
- Remove location suffixes (city, mall names)
- Use existing YNAB payee name when known
- Hebrew preferred for Hebrew businesses unless user has English name in YNAB
- User confirms payee names during review
