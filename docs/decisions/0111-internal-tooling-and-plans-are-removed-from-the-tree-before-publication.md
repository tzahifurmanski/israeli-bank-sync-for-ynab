# 111. Internal tooling and plans are removed from the tree before publication

- **Status:** Amended by [#142](0142-curate-the-process-material-and-confine-private-references-to-decision-records.md)
- **Date:** 2026-11-27
- **Area:** CI and process
- **Supersedes:** [#42](0042-instruction-file-trim-is-a-script-enforced-skill-sourced.md)
- **Since then:** The two tool configs kept until publication left the tree with the launch drafts, the repository-settings list and the upstream proposal drafts, and the settings example lost its plugin enable and attribution block ([#142](0142-curate-the-process-material-and-confine-private-references-to-decision-records.md)).

**Context.** The repository is being prepared for publication (YNA-183). Some tracked material
is not part of the product and would confuse a stranger: a design-tool export, agent
execution plans and specs, a personal Claude skill with its tests, and a one-off probe that can
WRITE canary transactions to a real YNAB budget when armed.

**Decision.** Remove these from the tree. All of it stays in the private git history.
- `design_handoff_ynab_sync/` (17 files, a design-tool export).
- `docs/superpowers/` (11 files: the September 2026 hardening and test-coverage specs and
  plans) and `docs/plans/` (5 files: per-ticket task lists).
- `tools/claude-skills/instructions-trim/` (7 files) and the `src/ci/instructions-trim-*`
  tests and their helper (4 files). `tools/` is gone.
- `scripts/probe-ynab-splits.ts`. No other script or test used it. The measured split facts
  live in [#25](0025-model-ynab-split-transactions-as-a-first-class-row-type.md), in
  `docs/reference/sync-logic.md` and in the `src/sync/splits.ts` comment; none depended on the
  script being present. To re-measure, write a new probe.
- Every live pointer to these paths is gone: the ESLint ignore and allow-list entries, the
  Prettier ignore, the Jest coverage exclusion, the module map, the doc map and CLAUDE.md.
  Old decision records, `docs/LESSONS.md` and `docs/STATUS.md` still name the paths as history,
  and their bodies were not rewritten.
- Kept on purpose: `scripts/probe-payee-map.ts` (GET-only) and `scripts/probe-onezero-login.ts`
  (it signs in to OneZero and `--otp` places one phone call, but it never writes to a bank or a
  budget).
- Kept until publication, and handled then: `.claude/ship-it.config.json`,
  `.claude/dependabot-triage.config.json` and `.claude/settings.example.json`.

**Alternatives considered.** Keeping the plans as "historical records" (rejected: they name
internal process and add nothing to a reader of the product). Keeping the probe behind its
arming flag (rejected: a published script that can write to a real budget is a hazard, and
the measurements it produced are already recorded). Rewriting history to drop the files
(rejected: the history is private and the files stay useful there).

**Consequences.** The instruction-file trim tests no longer run in CI, so CLAUDE.md's size is
no longer machine-checked. The `src/ci` docs guards still hold the module map, the route
table and the decision index. Coverage thresholds: see `docs/STATUS.md` (2026-11-27 entry).
A reader following an old decision's link to a removed file finds plain text, not a link.
