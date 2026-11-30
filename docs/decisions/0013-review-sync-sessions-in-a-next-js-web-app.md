# 13. Review sync sessions in a Next.js web app

- **Status:** Amended by [#24](0024-remove-ai-entirely-and-retire-the-legacy-per-account.md)
- **Date:** 2026-02-08
- **Area:** Product and architecture
- **Original title:** Transaction Review Web GUI (2026-02-08)
- **Amends:** [#1](0001-use-mcp-servers-instead-of-standalone-scripts.md)
- **Since then:** The natural-language AI categorisation described here was removed ([#24](0024-remove-ai-entirely-and-retire-the-legacy-per-account.md)).

**Decision:** Build a Next.js web app for reviewing sync sessions instead of CLI/conversation-based review

**Rationale:**
- Large transaction sets (100+) are unwieldy in conversation
- Web GUI allows inline editing of payee names, category selection with search, bulk actions
- AI-assisted categorization via natural language instructions
- Session-based workflow: create session → review in GUI → import to YNAB
- Persistent sessions survive conversation context resets
