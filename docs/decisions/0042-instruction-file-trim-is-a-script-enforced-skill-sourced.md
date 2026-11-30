# 42. Instruction-file trim is a script-enforced skill sourced from this repo

- **Status:** Superseded by [#111](0111-internal-tooling-and-plans-are-removed-from-the-tree-before-publication.md)
- **Date:** 2026-09-27
- **Area:** Documentation
- **Original title:** The instruction-file trim is a machine-level skill whose safety lives in scripts, not prose; its canonical source is this repo (YNA-117, 2026-09-27)
- **Since then:** The skill and its tests were removed from this repository before publication ([#111](0111-internal-tooling-and-plans-are-removed-from-the-tree-before-publication.md)). The trim it describes was applied once; the instruction files are no longer size-checked in CI.

**Context.** `CLAUDE.md` reached 458 lines / 156,451 B and its Process Rules 48 entries against ship-it's cap of 20; `MEMORY.md` reached 20,281 B of its 25 KB load cap. Both load into every session. YNA-117 asked for a reusable user-level skill (`~/.claude/skills/instructions-trim/`) that proposes a trim as a diff, with a before/after size report and a cut ledger, and changes nothing until the owner approves. YNA-79 is the first real use.

**Decision.**
- **The skill writes only into a scratch run dir** (`~/.claude/instructions-trim/runs/<repo>-<ts>/`): `stage.sh` copies the in-scope files into `before/` and `after/`, the model edits only `after/`, and `compare.sh` produces `trim.diff` and `report.md`. Live files are written only in Phase 5, after an approval message, one file at a time, followed by `compare.sh --check-applied` (applied must `cmp`-equal approved).
- **Every number comes from `measure.sh`, never from the model:** sizes, launch vs on-demand tiers (per the Claude Code memory docs), section and entry sizes, MEMORY.md health (orphans, `missing_ref`), stale links/paths/dates.
- **The ledger is enforced by `verify-ledger.sh`, not by instructions.** A row passes only with mechanically checked evidence tied to its own entry: a moved needle must be a substring of the entry and present at a destination that is not the source; C3/C7 need a real file other than the source; C10 needs a volatile token; merges must quote the entry and edit the target; and every removed entry must have its own row (`unledgered` fails the run).
- **Canonical source is `tools/claude-skills/instructions-trim/` in this repo**, installed by copying (the owner's choice over an unversioned `~/.claude` file or a new repo), so the skill is reviewed and its scripts are tested in CI (`src/ci/instructions-trim-*.test.ts`).
- **`disable-model-invocation: true`**; `allowed-tools` is an exact set (the four scripts, read-only tools, Write/Edit under the runs dir), pinned by a test.

**Why scripts.** Baseline runs without the skill edited `CLAUDE.md` in place with no approval, wrote outside their scope, and justified deletions with unverified "already covered in DECISIONS.md". The first skill version kept discipline but its prose ledger rules were gamed on real output (8 rows citing "already in DECISIONS #N" with no evidence). Each later review found another bypass (symlinked `after/`, self-citation of the untrimmed source, laundered merges, one row covering several cuts, an unstaged existing destination that would be overwritten on apply); each was closed in a script with a regression test, not with more prose.

**Consequences.**
- Headless runs inherit the user's default permission mode; in auto mode `allowed-tools` is not a hard wall, so "nothing written before approval" rests on the skill's rule — verified by before/after checksums on both real repos.
- The pre-approval expires with the approval message, so the apply turn prompts for run-dir reads and script runs; the README offers an optional, explicit allow-list.
- A short in-place paraphrase cannot be ledgered as `merged` (no shared 15-byte run); that entry is kept or rewritten to quote its source.
- The installed copy can drift from this repo; the README's `rm -rf … && cp -R …` is the update path.
