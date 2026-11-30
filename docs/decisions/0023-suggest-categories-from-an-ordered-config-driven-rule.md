# 23. Suggest categories from an ordered, config-driven rule list

- **Status:** Amended by [#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)
- **Date:** 2026-07-25
- **Area:** Sync and matching
- **Original title:** Category-conventions rules config (standalone PR 3, 2026-07-25)
- **Since then:** Since 2026-11-14 only the live `config/category-rules.json` is read; a missing file means no conventions ([#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)).

**Decision:** the merchant-category conventions (bakeries→Groceries, cafés→Dining Out, תרופות→Medical, …) moved from prose/AI into a config-driven ORDERED regex rule list: pure `src/sync/category-rules.ts` + fs loader `category-rules-io.ts`, seed `config/category-rules.example.json` + schema + gitignored live file, hooked into `resolvePayeeAndCategory` AFTER alias → exact history → substring, ONLY when the category is still null. Suggestion-only (`source: 'rule'`, medium confidence) — nothing imports without review approval.

**Key sub-decisions:**
- **Why a config fallback:** the AI suggest bar retires in PR 4 — the conventions need a deterministic, user-editable home that doesn't depend on an LLM call.
- **Why AFTER alias/history:** learned data (user renames, the payee's actual YNAB categorization history) beats generic conventions; a rule never overrides a category history already resolved. Matched against both the raw description and the resolved payee, so a renamed payee still hits its convention.
- **First-match-TERMINAL + never-guess:** rules are ordered (restaurants/cafés before bakeries so רולדין lands on Dining Out) and a matched rule whose category name doesn't resolve against the session snapshot (unknown or ambiguous) produces NO suggestion rather than falling through to a later — wronger — rule.
- **Wholesale-per-file live override** (unlike provider-rules' per-provider or aliases' per-key merge): the rules are ONE ordered list, so a partial merge has no meaningful semantics — a present live file replaces the seed entirely.
- **Fail-loud, fail-fast:** same validation posture as provider-rules (empty pattern / invalid regex / unknown key → rule-naming error); `scripts/sync-cli.ts` loads it beside provider-rules BEFORE any account syncs. Pure/IO split (`category-rules.ts` / `category-rules-io.ts`) because the webpack-bundled `session-writer.ts` imports the engine — the pure module gets a `next.config.ts` alias, the loader stays server/CLI-only.
