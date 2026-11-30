# 24. Remove AI entirely and retire the legacy per-account scripts

- **Status:** Active
- **Date:** 2026-07-26
- **Area:** Product and architecture
- **Original title:** AI removed entirely; legacy per-account scripts retired (standalone PR 4, 2026-07-26)
- **Amends:** [#1](0001-use-mcp-servers-instead-of-standalone-scripts.md), [#8](0008-require-a-category-on-every-transaction-before-import.md), [#13](0013-review-sync-sessions-in-a-next-js-web-app.md), [#16](0016-add-multi-account-review-alongside-the-single-session.md)

**Decision:** the web AI feature is deleted — the AI suggest API route and its `web/src/lib/ai.ts` client, both AI instruction bars (single-session + `/review`), the Ctrl+I shortcut, and the Anthropic SDK dependency — and the legacy per-account session scripts (`create-hapoalim-session.ts`, `create-onezero-session.ts`, `create-isracard-session.ts`) plus their hard-coded classifier (`src/sync/hapoalim-classify.ts` + its test) are retired. `scripts/fetch-hapoalim.ts` and `scripts/onezero-get-token.ts` survive as fallback CLIs only.

**Rationale & sub-decisions:**
- **No-AI Definition of Done:** the standalone-app plan's goal was an app that runs with no LLM anywhere in the loop — one 1Password prompt at boot, deterministic behavior, nothing that needs an API key or a model to categorize money.
- **Config-driven rules replaced the judgment calls:** everything the AI bar and the scripts' hard-coded classifiers used to decide now lives in reviewable config — provider-rules (transfers/skips/cc-splits/memo-payees, #20), category-rules (merchant conventions, #23), learned payee aliases (#18), and sign-aware YNAB payee history. All of it is suggestion-only behind the same review-first gate.
- **Single pipeline = one code path honoring everything by construction:** with `scripts/sync-cli.ts` as the ONLY session creator, the decisions ledger, learned aliases, and the income-only category policy are applied on every sync without per-script wiring — the class of bug where a legacy script silently skipped part of the ledger cannot recur.
- **Deliberate keep — the legacy "AI" suggestion-source chip:** session files created before this PR may carry AI-era `categorySuggestion.source` values (`business_name`/`provider_category`/`web_search`/`fuzzy_match`); `src/sync/review-table-view.ts` still maps them to an "AI" chip so old sessions stay renderable. Display-only — nothing generates these sources anymore.
