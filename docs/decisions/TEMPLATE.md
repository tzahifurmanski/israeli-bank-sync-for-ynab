# N. The decision, stated in at most twelve words

- **Status:** Active
- **Date:** YYYY-MM-DD
- **Area:** one of the areas in the index

<!--
How to add a decision

1. Copy this file to `NNNN-short-title.md`, where NNNN is 1000 plus the number of the ticket (of
   the pull request, if there is no ticket), and the rest is the whole title in lower-case words joined by hyphens (an apostrophe
   becomes a hyphen: `onezero-s`). The docs guard holds the name to the title: a shortened name
   must be the title's first whole words and must not end on a word such as "and", "the" or
   "not".
2. Fill in the header. `Area` must be one of the section names in `docs/DECISIONS.md`.
3. If this decision replaces an earlier one, add a header line here:
       - **Supersedes:** [#N](NNNN-short-title.md)
   and change the earlier file's status to `Superseded by [#M](MMMM-this-file.md)`.
   If it changes part of an earlier one that otherwise still holds, use `- **Amends:**` here and
   `Amended by` there in the same way. In both cases add or extend the earlier file's
   `- **Since then:**` line: one or two sentences on what changed, naming this decision.
   Never delete or rewrite the BODY of an earlier decision. Its reasoning is the record.
4. Run `npm run test:sync -- src/ci/docs-guards.test.ts`. It checks the header, checks that the
   relation is stated at both ends, and prints the index rows `docs/DECISIONS.md` must carry.
   Paste them.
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
