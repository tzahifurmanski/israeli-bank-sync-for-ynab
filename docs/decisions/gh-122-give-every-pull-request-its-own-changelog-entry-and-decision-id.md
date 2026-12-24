# gh-122. Give every pull request its own changelog entry and decision id

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** CI and process
- **Amends:** [#67](0067-keep-one-file-per-decision-and-guard-the-docs-with-a-test.md)

**Context.** Several agents work at once, so many pull requests are open together. On 2026-12-24
there were 13, and 48 of their 78 pairs were in conflict with each other. `CHANGELOG.md` was in
40 of those pairs and `docs/DECISIONS.md` in 22; 18 pairs had no other conflict. Each merge put the
others in conflict again, and each conflict cost a round of an agent, a CI run and a review.

The cause was two shared lists. Every change added a line at the top of the same section of the
changelog. Every new decision took the next number, which was the same one for all of them, and
added a row to the index. Git cannot see two decisions with one number as a conflict when their
files have different names: two decisions 180 were merged within a minute, each with green checks,
and `main` failed its own docs guard.

**Decision.** A pull request adds files of its own and edits no list that others edit too.

- A changelog entry is a file, `changelog.d/<ticket>.<kind>.md`. `npm run changelog` prints them
  all, and `npm run changelog -- --release <version>` moves them into `CHANGELOG.md`.
- A new decision has the id `gh-<ticket>`, with the number of its issue, or of its pull request
  when there is no issue. GitHub gives a number once, so no counter is kept. It is cited as
  `DECISIONS #gh-<ticket>`. Decisions 1 to 181 keep their numbers and every citation of them.
- The index is printed from the headers by `npm run decisions` and is not in the tree.

`src/ci/changelog-entries.test.ts` refuses an unreleased line in `CHANGELOG.md`, and
`src/ci/docs-guards.test.ts` refuses a new number, an id that is there twice and an index row in
`docs/DECISIONS.md`.

**Alternatives considered.**

- **Resolve the conflicts as they come.** This is done for the rest, but here it repeats the same
  work after every merge and finds nothing out.
- **`merge=union` for the two files.** It keeps the lines of both sides without a look at them, and
  two decisions with one number stay two decisions with one number.
- **Number a decision when it is merged.** The number would change after the code cites it, and a
  step after the merge would have to push to `main`.
- **Name a decision by its date and title.** It needs no ticket, but a citation in a code comment
  becomes a line of its own.

**Consequences.**

- The list of decisions is not a page on GitHub any more. The directory lists the files by title,
  and the command prints the index with the status of each.
- Pull requests that change the same code still conflict, and so do two that replace the same
  earlier decision, which is right.
- The module map and the architecture document's route table stay lists that a new module or route
  edits. They were in far fewer conflicts.
- A pull request that was open when this was merged moves its changelog line and its record once.
