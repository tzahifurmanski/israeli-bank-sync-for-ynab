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
the decision whose file name starts with that number. Decisions 1 to 181 are numbered. A later one
has the number of its GitHub issue or pull request, as in "DECISIONS #gh-122". No id is ever reused,
so those references stay valid.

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

1. Copy [decisions/TEMPLATE.md](decisions/TEMPLATE.md) to `decisions/gh-<ticket>-<title>.md`, with
   the number of its issue, or of its pull request when there is no issue.
2. If it replaces or changes an earlier decision, say so in its `Supersedes` or `Amends` line,
   and change the earlier file's `Status` and `Since then` lines to match.
3. Run `npm run test:sync -- src/ci/docs-guards.test.ts`. It checks the header and both ends of the
   relation.

Add no row here and take no next number: both put every other open pull request in conflict
([#gh-122](decisions/gh-122-give-every-pull-request-its-own-changelog-entry-and-decision-id.md)).
