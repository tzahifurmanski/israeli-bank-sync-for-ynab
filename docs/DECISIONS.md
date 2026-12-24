# Decisions

Why Israeli Bank Sync for YNAB is built the way it is. Each decision is one file under [decisions/](decisions/).
`npm run decisions` prints the index: every decision by area, with its date and status. For how the
system works today, read [ARCHITECTURE.md](ARCHITECTURE.md).

The `PR #n`, `YNA-n` and short commit hashes in the records point into the project's private
pre-release history, so they do not resolve in the public repository ([process.md](process.md#what-is-private)).

## How to read a decision

Every file starts with a short header.

- **Status** says whether the decision still holds:
  - **Active**: follow it.
  - **Amended by**: the core holds, and a later decision changed part of it. Read both.
  - **Superseded by**: a later decision replaced it. Following the old one would now be wrong.
- **Supersedes** and **Amends** are the same relation seen from the later decision: what it
  replaced, and what it changed.
- **Since then**, when present, says in a sentence or two what changed after the decision was
  made. The text below the header is the decision as it was written at the time, and is never
  rewritten.
- **Recorded**, when present, marks a decision that was written down after the fact. Those
  records are assembled from the status log, the reference documents and the commit history,
  and say "none recorded" where the record is silent.
- **Original title** is the heading the decision had in the single-file log it came from.

The date is the day the decision was made, which can be earlier than the day its pull request
merged. Decisions 1 to 7 carried no date; theirs is the day the log was first committed.

## References from elsewhere

"DECISIONS #N" in a code comment, a workflow file, a reference document or `CLAUDE.md` means
decision N, the file whose name starts with that number. Numbers are never reused, so those
references stay valid.

Older records cite entries of "the status log" (`docs/STATUS.md`) by title and date, often in a
**Sources** line. That file was a dated log of everything that shipped; it is now a short
current-state page, and the log stays in the project's private history
([#116](decisions/0116-status-becomes-a-current-state-page-the-dated-log-leaves-the-tree.md)).

Inside the older decisions, a bare "#N" is sometimes another decision and sometimes a pull
request. The surrounding sentence says which.

`PR #N`, a bare `#N` that is a pull request, `YNA-N` and short commit hashes point at the
project's private development history: pull requests, an issue tracker and commits that are not
public. They are kept because they tie a decision to the change that made it.

## How to add a decision

1. Copy [decisions/TEMPLATE.md](decisions/TEMPLATE.md) to a file with the number 1000 plus the
   number of its ticket, so ticket 89 gives `1089-short-title.md`. Without a ticket, use the number
   of the pull request. Never take the next free number: another open pull request may have it too.
2. If it replaces or changes an earlier decision, say so in its `Supersedes` or `Amends` line,
   and change the earlier file's `Status` and `Since then` lines to match.
3. Run `npm run test:sync -- src/ci/docs-guards.test.ts`. It checks the header and both ends of the
   relation.

Add no row here: that put every other open pull request with a decision in conflict
([#1122](decisions/1122-keep-each-changelog-entry-in-its-own-file-and-print-the-decision-index.md)).
