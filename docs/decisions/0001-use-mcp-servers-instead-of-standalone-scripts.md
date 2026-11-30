# 1. Use MCP servers instead of standalone scripts

- **Status:** Amended by [#13](0013-review-sync-sessions-in-a-next-js-web-app.md), [#17](0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md), [#24](0024-remove-ai-entirely-and-retire-the-legacy-per-account.md)
- **Date:** 2026-02-05
- **Area:** Product and architecture
- **Original title:** MCP Architecture
- **Since then:** The web app became the product ([#13](0013-review-sync-sessions-in-a-next-js-web-app.md), [#17](0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md)), and the MCP servers an optional integration ([#24](0024-remove-ai-entirely-and-retire-the-legacy-per-account.md)).

**Decision:** Use MCP servers instead of standalone scripts

**Rationale:**
- Native integration with Claude Code
- Interactive workflow (fetch → review → approve → sync)
- Human-in-the-loop for transaction approval
- Extensible for future tools
