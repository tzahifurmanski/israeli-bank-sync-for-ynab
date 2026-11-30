# 20. Classify rows with config-driven provider rules, always behind review

- **Status:** Amended by [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md), [#64](0064-match-a-rule-classified-transfer-to-its-pending.md), [#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)
- **Date:** 2026-07-25
- **Area:** Sync and matching
- **Original title:** Config-driven provider-rules engine, review-first (standalone PR 2, 2026-07-25)
- **Supersedes:** [#11](0011-auto-import-checking-account-transfers-and-review-the-rest-in-a-session.md)
- **Amends:** [#18](0018-persist-learned-payee-renames-and-apply-them-first.md)
- **Since then:** An unresolved transfer target no longer degrades quietly to a regular row. Targets are validated before any account syncs ([#64](0064-match-a-rule-classified-transfer-to-its-pending.md)), provider by provider ([#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md)). Since 2026-11-14 only the gitignored live `config/provider-rules.json` is read; a missing file means no rules, and the example is a generic template ([#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)).

**Decision:** classification (transfers / skips / cc-splits / memo-payees / category hints) moved from per-account scripts into a pure engine (`src/sync/provider-rules.ts`) driven by `config/provider-rules.example.json` (committed seed) + gitignored `config/provider-rules.json` (merge-load, live wins per provider). The sync worker classifies rows before review; **nothing rules-driven imports without user approval** — a rules-marked transfer is pre-filled but un-approved (same `rowIsApprovable` gate as hand-marked transfers). This deliberately retires the legacy scripts' pre-review auto-import of transfers.

**Key sub-decisions:**
- **Seeds ported byte-exact** from the battle-tested classifiers (`hapoalim-classify.ts`, `create-onezero-session.ts::classifyTransfer`) and, for the ONE PLUS skips (never in code), from the real Feb-2026 session file. Reviewer-verified byte identity.
- **Fail-loud config**: a present-but-broken live file (bad JSON/shape, unknown group, empty pattern, invalid regex) throws a rule-naming error and the worker fails fast — an empty pattern would classify every row, a misspelled group key would silently disable rules; both are rejected at load AND classify time.
- **Never guess**: unresolvable transfer-target names → regular row + redacted stderr diagnostic; ambiguous category names (two categories normalizing identically) → fall through to normal resolution; non-pair cc-split dates → regular rows in review.
- **Alias-capture exclusion**: rule-derived payee renames set `payeeSource: 'rule'` and the import route excludes them from YNA-45 alias capture — otherwise a generic bank description (`העברה בבנקאות בערוץ ישיר`) would be learned as one specific person and confidently mislabel other people's transfers on later syncs.
- **Module boundary**: `ResolvedRowDirective` lives in `types.ts` so the webpack-bundled `session-writer.ts` never imports the engine (no new `next.config.ts` alias).
