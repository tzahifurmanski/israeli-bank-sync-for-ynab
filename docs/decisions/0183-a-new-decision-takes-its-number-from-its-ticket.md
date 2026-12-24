# 183. A new decision takes its number from its ticket

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** CI and process

**Context.** Every decision took the next free number, and the docs guard held the log to 1..N with
no gap. That works while one pull request is open at a time. On 2026-12-24 more than ten were
open, each written from its own ticket. Two that had both taken 180 were merged one after the
other. Git saw no conflict, because the file names differ, and CI does not run on `main`, so the
guard failed first on every other pull request that had `main` merged in. Five more open ones had
taken 180 as well, and three had taken 182. Each merge would have made the others renumber their
file, its index row and every reference to it, and run CI again.

**Decision.** This is the last decision with the next free number. A later one has the number 1000
plus the number of its ticket, or of its pull request if it has no ticket. Tickets and pull
requests share one count on GitHub, so nobody else can have that number. The docs guard holds 1 to
183 to no gap, refuses a number that two files share, and refuses 184 to 1000. A reference to a
decision must name one that exists, which used to be checked against the highest number only.

A ticket that needs a second decision gives that one the number of its pull request.

**Alternatives considered.**

- *Give the number at the merge.* The number is in the file name, the index and code comments, so
  somebody would have to change a pull request that was reviewed already.
- *Allow two decisions to share a number.* "DECISIONS #180" would no longer name one decision.
- *Drop numbers and use names.* Hundreds of references in code and docs cite a number.

**Consequences.** The numbers no longer say in which order decisions were made; the date does. An
open pull request that took the next free number renames its file once. The guard has a test of the
rule on made-up logs, so it cannot be loosened unnoticed.
