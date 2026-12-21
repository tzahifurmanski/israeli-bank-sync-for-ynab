# 159. Group CodeQL's bumps and commit the Dependabot triage config

- **Status:** Active
- **Date:** 2026-12-21
- **Area:** CI and process

**Context.** The Dependabot harvest of 2026-12-21 found two failures with one cause. Dependabot
treats `github/codeql-action/init` and `github/codeql-action/analyze` as two dependencies, so it
opened one pull request for each (PR #29 and PR #30, and PR #12 and PR #13 before them). Each
failed alone, because CodeQL refuses a workflow whose `github/codeql-action` steps use different
versions, and the two had to be combined by hand (PR #34). The same harvest ran the
`/dependabot-triage` skill on its defaults: the skill reads `.claude/dependabot-triage.config.json`
from `origin/main`, and this repository had none, because `.gitignore` ignores all of `.claude/`.
So the harvest ran without the scenario suite or `coverage:drift` among its gates, and with no
hold on `israeli-bank-scrapers`.

**Decision.**

- `.github/dependabot.yml`'s `github-actions` entry gets two groups whose pattern is
  `github/codeql-action*`: `codeql` (`applies-to: version-updates`) and `codeql-security`
  (`applies-to: security-updates`), since a group covers version updates only unless it says
  otherwise. Every CodeQL step moves in one pull request. The rest of the file is unchanged.
- `.claude/dependabot-triage.config.json` is committed. Its gates are `lint`, `typecheck`,
  `format:check`, `test:coverage`, `coverage:drift`, `build` and the scenario suite
  (`cd web && npx vitest run src/scenarios`). It holds `israeli-bank-scrapers`, quoting AGENTS.md:
  a scraper bump is never merged on green CI alone, the maintainer syncs real accounts first and
  the patch must be regenerated. It uses `mergeMethod` `squash` and `minReleaseAgeDays` 3.
- `.gitignore` keeps everything under `.claude/` ignored at any depth (`**/.claude/*`) and
  un-ignores only `/.claude/dependabot-triage.config.json`. The reason `.claude/` was ignored
  still holds: a committed Claude Code settings file would widen what the review job may run.
  This file is data for one skill, which no workflow and no Claude Code setting loads.

The config leaves out `issueTracker` (the tracker is private, so a close puts its reason in the
pull request comment), and `smoke` and `e2e`: the Playwright ports default to 3141, where the
maintainer's live app listens, and a run there would reuse that server. CI's e2e job is the
signal.

**Alternatives considered.** Pinning CodeQL by hand and ignoring its bumps: it would fall behind
on a security tool. Keeping the triage config local and untracked: the skill reads it from
`origin/main`, so an untracked copy is never read. Un-ignoring all of `.claude/`: it would let a
settings file be committed by accident, which is what the ignore exists to stop.

**Consequences.** A CodeQL bump arrives as one grouped pull request. A change to the triage
config is a `.claude/**` change, so the review skips it like a workflow change and the maintainer
reviews it. If Dependabot ever names CodeQL's steps differently, the group stops matching and the
split pull requests come back; the cure is the pattern, not a hand-combined pull request.
