# 98. Run CI on every change and drop the docs-only workflow

- **Status:** Amended by [#165](0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md), [#166](0166-run-ci-on-pull-requests-only-not-after-a-merge.md)
- **Date:** 2026-11-15
- **Area:** CI and process
- **Amends:** [#77](0077-gate-docs-only-changes-guard-the-ci-workflow-itself-and-enforce-the-coverage-ratchet.md), [#95](0095-start-every-ci-job-at-once-and-cut-the-test.md)
- **Since then:** `ci.yml` still starts on every change and `unit-gates` always runs, but a pull request to main that changes only documents skips the other jobs ([#165](0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md)). It no longer runs on a push to main ([#166](0166-run-ci-on-pull-requests-only-not-after-a-merge.md)).

**Context.** `ci.yml` skipped docs-only changes (`paths-ignore` on `**.md`, `docs/**` and `design_handoff_ynab_sync/**`). [#77](0077-gate-docs-only-changes-guard-the-ci-workflow-itself-and-enforce-the-coverage-ratchet.md) added `docs-guards.yml` so those changes still ran `src/ci`, the tests that read the docs, the decision index, the module map, the route table and the instruction files. [#95](0095-start-every-ci-job-at-once-and-cut-the-test.md) then made that workflow skip its tests on a mixed PR, where `ci.yml` runs them anyway.

That arrangement was paying for a case that hardly ever happens:

- **Docs-only changes are rare.** Only 3 of the last 100 first-parent commits on `main` were docs-only (counted 2026-11-15: #193, #95 and #70). Almost every PR updates the docs together with the code, as CLAUDE.md asks. So docs-guards ran on 54 of the 64 CI runs #95 measured, nearly always as a duplicate.
- **The skip that removed the duplicate was heavy.** It needed:
  - a fifth copy of the docs path list, as a shell `case` arm;
  - a `scope` step that diffed GitHub's merge commit (`fetch-depth: 2`, a merge-commit check, unquoted NUL-separated paths, and a 300-file rule);
  - about 200 lines of guard tests.
  Its first version failed open: git quotes non-ASCII paths by default, so a docs-only PR with a Hebrew file name would have run no guard at all. Two reviews of #191 caught it before merge.
- **It was never on the critical path.** docs-guards took about 1.2 minutes against a CI cycle of 3.5 to 4 minutes. It cost billed minutes only: 1 per mixed PR push after #95, and 2 per mixed push to main, where the skip did not apply.

**Decision.**

- `ci.yml` has no path filter on `pull_request` or `push`. Every change, docs-only included, runs the whole workflow, and it is the only workflow that runs `src/ci`.
- `docs-guards.yml` is deleted, with its `scope` step and all its guards and tests.
- `src/ci/ci-gates.test.ts` now pins three things:
  - guard 4: neither `ci.yml` trigger filters by `paths` or `paths-ignore`;
  - guard 5: the coverage-gated sync step and `src/jest.config.js` still cover `src/ci`, because nothing else runs it;
  - guard 6: `npm run typecheck` covers every `src/` file, now that ts-jest only transpiles.
- `src/ci/workflow-guards.test.ts` no longer requires `docs-guards.yml` to exist.

**Alternatives considered.**

- **Keep #95's skip:** rejected. Its complexity buys about 1 billed minute per mixed push, and it already had one fail-open bug.
- **Read the docs paths from the workflow at run time** (with `yq`) to remove the `case` copy: rejected. It is still a second mechanism, and it depends on the runner image.
- **Keep docs-guards without the skip,** as #77 had it: rejected. It duplicates `src/ci` on almost every PR.
- **Skip only `e2e` on docs-only PRs:** not taken. That is the per-area path gate [#30](0030-cut-ci-cost-on-the-review-workflow-do-not-path-gate.md) measured and rejected, and docs-only PRs are too rare to matter.

**Consequences.**

- **Docs-only changes cost more.** A docs-only PR push now pays a full CI cycle: about 10 billed minutes and a 3.5 to 4 minute wait, against about 1 to 2 minutes before. A docs-only push to main runs `unit-gates` and `unit-utc` (e2e is PR-only), about 6 billed minutes.
- **Mixed changes cost less.** A mixed PR push saves docs-guards' 1 billed minute, and a mixed push to main saves 2. On a day like 2026-11-14 (47 PR pushes, 14 merges), that is about 75 billed minutes, against roughly 10 to 20 for an occasional docs-only PR.
- **There is one CI workflow to reason about.** Every change gets the same checks. The two docs-guards checks disappear from the PR checks list and from the merge gate.
- **Revisit the trade if it moves.** If docs-only PRs become common (for example a run of documentation-only work), re-measure the ratio before bringing a docs workflow back. #77 and #95 hold the designs, and #95 records the quoting trap.
