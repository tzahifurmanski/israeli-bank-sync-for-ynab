# 1122. Keep each changelog entry in its own file and print the decision index

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** CI and process
- **Amends:** [#67](0067-keep-one-file-per-decision-and-guard-the-docs-with-a-test.md)

**Context.** Several agents work at once, so many pull requests are open together. On 2026-12-24
there were 13, and 48 of their 78 pairs were in conflict with each other. `CHANGELOG.md` was in
40 of those pairs and `docs/DECISIONS.md` in 22; 18 pairs had no other conflict. Each merge put the
others in conflict again, and each conflict cost a round of an agent, a CI run and a review.

The cause was two shared lists. Every change added a line at the top of the same section of the
changelog, and every new decision added a row to the index. [#183](0183-a-new-decision-takes-its-number-from-its-ticket.md)
ended the clash of the numbers, but a decision still added its row.

**Decision.** A pull request adds files of its own and edits no list that others edit too.

- A changelog entry is a file, `changelog.d/<ticket>.<kind>.md`. `npm run changelog` prints them
  all, and `npm run changelog -- --release <version>` moves them into `CHANGELOG.md`.
- The index of the decisions is printed from their headers by `npm run decisions` and is not in the
  tree.

`src/ci/changelog-entries.test.ts` refuses an unreleased line in `CHANGELOG.md`, and
`src/ci/docs-guards.test.ts` refuses an index row in `docs/DECISIONS.md`.

**Alternatives considered.**

- **Resolve the conflicts as they come.** This is done for the rest, but here it repeats the same
  work after every merge and finds nothing out.
- **`merge=union` for the two files.** It keeps the lines of both sides without a look at them, so
  a changed row or line stays there twice.

**Consequences.**

- The list of decisions is not a page on GitHub any more. The directory lists the files by title,
  and the command prints the index with the status of each.
- Pull requests that change the same code still conflict, and so do two that replace the same
  earlier decision, which is right.
- The module map and the architecture document's route table stay lists that a new module or route
  edits. They were in far fewer conflicts.
- A pull request that was open when this was merged moves its changelog line to a file once, and
  drops its index row.
