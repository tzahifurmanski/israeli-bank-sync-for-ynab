# gh-N. The decision, stated in at most twelve words

- **Status:** Active
- **Date:** YYYY-MM-DD
- **Area:** one of the areas in the index

<!--
How to add a decision

1. Copy this file to `gh-N-short-title.md`, where N is the number of the change's GitHub issue, or
   of its pull request when there is no issue (a second record for the same one is `gh-Nb`). The
   heading above starts with the same id. The rest of the name is the whole title in lower-case
   words joined by hyphens (an apostrophe becomes a hyphen: `onezero-s`). The docs guard holds the
   name to the title: a shortened name must be the title's first whole words and must not end on a
   word such as "and", "the" or "not".
2. Fill in the header. `Area` must be one of the areas that `npm run decisions` prints.
3. If this decision replaces an earlier one, add a header line here:
       - **Supersedes:** [#40](0040-short-title.md)
   and change the earlier file's status to `Superseded by [#gh-N](gh-N-this-file.md)`.
   If it changes part of an earlier one that otherwise still holds, use `- **Amends:**` here and
   `Amended by` there in the same way. In both cases add or extend the earlier file's
   `- **Since then:**` line: one or two sentences on what changed, naming this decision.
   Never delete or rewrite the BODY of an earlier decision. Its reasoning is the record.
4. Run `npm run test:sync -- src/ci/docs-guards.test.ts`. It checks the header and that the
   relation is stated at both ends. There is no index to update: `npm run decisions` prints it.
5. Delete this comment.

The only header keys are Status, Date, Area, Original title, Supersedes, Amends, Recorded and
Since then. `Recorded` is for a decision written down after the fact: say when it was recorded
and from which sources, and write "none recorded" wherever the record is silent. Do not
reconstruct a reason nobody wrote down.

Write for a reader who was not there. A decision that only says what was done, without the
problem it answered and what was rejected, is the kind that gets undone by accident.
-->

**Context.** The problem, and what made it need a decision now. Name the incident, ticket or
pull request.

**Decision.** What was chosen, concretely enough that a reader could tell whether the code
still follows it.

**Alternatives considered.** What else was on the table, and why each was not chosen. Say
"none recorded" if there were none.

**Consequences.** What follows from the decision: the rules it creates, what it costs, what
must be re-checked if it is ever revisited.
