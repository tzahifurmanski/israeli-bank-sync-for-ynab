# 50. Keep one-line rules in CLAUDE.md and move detail to on-demand docs

- **Status:** Active
- **Date:** 2026-10-01
- **Area:** Documentation
- **Original title:** CLAUDE.md keeps one-line rules; the detail lives in on-demand docs (instructions-trim, 2026-10-01)

**Context.** CLAUDE.md had grown to 463 lines / 170 KB (about 42.6K tokens), loaded at the start of every session. A worktree session loads it twice, because the main checkout's copy is an ancestor file, so each one paid about 89K tokens before doing anything. One bullet alone ran to 10 KB. The ship-it lessons cap (`maxEntries: 20`) was informational, and the section had 49 entries.

**Decision.** `/instructions-trim` (YNA-117) moved every removed line verbatim into files that are not auto-loaded:
- `docs/reference/setup-and-integrations.md`, `sync-logic.md`, `web-gui.md` and `dev-process.md`, whose headings match the old CLAUDE.md sections;
- `docs/LESSONS.md`, the full lessons log.

CLAUDE.md is now 182 lines / 21 KB of rules, each with a one-clause why, and points to those files. A run-dir ledger (242 rows, all verified) maps each cut to its destination. `.claude/ship-it.config.json` now appends lessons to `docs/LESSONS.md` (`maxEntries: 100`, informational only), so they do not grow back into the launch file.

**Consequences.**
- Before changing matching tiers, the ledger, splits, the real-sync pipeline or CI, read the matching `docs/reference/*.md`. CLAUDE.md alone no longer carries the rationale.
- New detail goes into the reference doc, and CLAUDE.md gains only a one-line rule.
