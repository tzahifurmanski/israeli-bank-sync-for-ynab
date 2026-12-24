# 67. Keep one file per decision, and guard the docs with a test

- **Status:** Amended by [#118](0118-scrub-the-old-records-once-for-publication-and-guard-the-docs.md), [#gh-122](gh-122-give-every-pull-request-its-own-changelog-entry-and-decision-id.md)
- **Date:** 2026-10-05
- **Area:** Documentation
- **Since then:** [#118](0118-scrub-the-old-records-once-for-publication-and-guard-the-docs.md) names each file after its whole title, and the guard refuses a name cut off mid-phrase; 35 files were renamed. It also edited old bodies once, for privacy, before publication, and added a guard against private links and home paths in the docs. New records are no longer numbered but named after their ticket, and the index is printed by `npm run decisions` and not kept in a file ([#gh-122](gh-122-give-every-pull-request-its-own-changelog-entry-and-decision-id.md)).

**Context.** A quality review on 2026-10-05 found that the architecture and decision documents were the weakest part of the project's documentation:

- `docs/ARCHITECTURE.md` described the MCP flow, which had become optional. The web app, the worker, the session files, the ledger, the rules and the aliases were not in it. It still gave the import id in a format replaced a month earlier.
- The decision log was one file of 170 KB with 54 entries, no index and no status. Entry 5 stated the old import id format, entry 6 the old time-zone handling, and entry 7 that new rows are created uncleared. None said it had been replaced.
- Twelve decisions the code depends on had never been written down. Their reasoning lived in the status log, the reference documents and agent memory.
- Nothing failed when any of this went stale.

**Decision.**
- One file per decision under `docs/decisions/`. Numbers are never reused. Entries 1 to 54 kept their numbers, so every existing "DECISIONS #N" reference still points at the right decision.
- Each file starts with a header: status, date and area. Status is Active, Superseded by, or Amended by, with a link to the later decision.
- A relation is stated at both ends. The later decision lists what it supersedes or amends; the earlier one names it in its status.
- The body of an earlier decision is never rewritten. When part of it no longer holds, a "Since then" line in its header says what changed and where.
- `docs/DECISIONS.md` is the index, grouped by area. The file headers are the source: the index is exactly what they render to.
- The twelve unrecorded decisions were written up as numbers 55 to 66. Each is marked as recorded retrospectively, lists its sources, and says "none recorded" where the record is silent. No reasoning was invented.
- `docs/ARCHITECTURE.md` was rewritten from the code, with a module map beside it in `docs/reference/module-map.md`.
- A test, `src/ci/docs-guards.test.ts`, compares each document with its source, in both directions wherever it can:
  - the index against the headers;
  - each relation against its other end, and every decision that is no longer simply active against its "Since then" line;
  - the module map's table for a directory against the files in that directory, so a new module fails and so does a row for a deleted one;
  - the API paths in the architecture document against the routes on disk;
  - every path, link and "DECISIONS #N" reference against what exists.
- A new source directory must be mapped or left out by name in the test. It cannot simply go unnoticed.

**Alternatives considered.**
- Keep one file and add an index. Offered to the owner and not chosen: it was the smaller change, but every lookup would still load 170 KB.
- Rewrite old decisions to match the code. Rejected: their reasoning at the time is the record, and a rewrite would erase why something changed.
- Turn every `#N` inside the old bodies into a link. Rejected: pull request numbers and decision numbers overlap, so many links would be wrong.
- Structured front matter for the header. Rejected: the header is prose a person can read on GitHub with working links, and its grammar is small enough to check as it is.
- Generate the index with a script. Not done: the project has no build step for docs, and a test that prints the expected rows gives the same single source with nothing new to run.

**Consequences.**
- Adding a decision is a new file, then pasting the index rows the test prints. `docs/decisions/TEMPLATE.md` is the form.
- A decision that replaces an earlier one cannot leave the earlier one reading as current: stating the relation in the new file makes the test demand the old file's status, its "Since then" line and its index row.
- Adding, renaming or deleting a source module or an API route without updating the documents fails the test.
- The test cannot check prose. Whether a description is true is still a review job.
- The bodies of entries 1 to 54 were moved unchanged. A few contain positional references, such as "(below)", that no longer point anywhere.
- Statuses were assigned on 2026-10-05 by reading each entry against the later entries and the code. If one is wrong, correct the file and its index row together.

**Sources.** Ticket YNA-125; the pull request that introduced this layout.
