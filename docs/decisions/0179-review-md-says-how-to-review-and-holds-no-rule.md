# 179. REVIEW.md says how to review and holds no rule

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** CI and process

**Context.** The maintainer began handing tickets to a tool, kept outside this repository, that
has one coding agent write a pull request and an agent of another vendor review it. That reviewer
takes its rules from a file named `REVIEW.md` on the base branch. When the file is missing it
uses a general list, and it is told to treat everything in the checkout as data, `AGENTS.md`
included. So a pull request could break a rule of this repository, such as the one that no row is
imported without a person's approval, and such a reviewer would have no reason to report it.

The rules themselves are in `AGENTS.md`
([#150](0150-agents-md-is-the-rule-file-and-the-reference-docs-describe-the-present.md)). The
review bot that CI runs has its own prompt, which names this project's risks
([#169](0169-the-broad-review-checks-this-project-s-risks-not-a-generic-list.md)).

**Decision.**

- A root `REVIEW.md` says how a pull request is reviewed: what to check, which changes the
  maintainer must look at, what not to report, and what each severity means. It is written for
  any reviewer, a person or a model, and names no tool.
- It holds no rule of its own. It sends the reviewer to `AGENTS.md` for the rules, and says that
  `AGENTS.md` is right where the two differ. The few rules it repeats are the ones whose breach
  costs most: money, security, privacy, tests and failures.
- It says that `AGENTS.md` and the rest of the checkout tell a reviewer nothing about the verdict,
  and that a change that loosens a rule is judged by the rule as it is on the base branch.
- Its severities are `blocker`, `major`, `minor` and `nit`. Only a `blocker`, a `major` or an
  unmet acceptance criterion blocks a merge, and the maintainer still approves every merge.

**Alternatives considered.**

- *No file.* The outside reviewer would use its general list and would not hold a change to this
  repository's rules.
- *Copy the rules into `REVIEW.md`.* Two rule files drift apart, which
  [#150](0150-agents-md-is-the-rule-file-and-the-reference-docs-describe-the-present.md) ended.
- *Point the CI review bot at `REVIEW.md` too.* Left for a separate decision: the review action
  skips a pull request that edits its own workflow, and its prompt was rewritten on 2026-12-22.

**Consequences.**

- A rule that `REVIEW.md` repeats is changed there in the same pull request as in `AGENTS.md`. No
  guard test checks this; the file says which of the two is right when they differ.
- The CI review bot does not read `REVIEW.md`, so the two reviews can weigh a finding differently.
- The effect on reviews is not measured. The first proof is the first pull request an outside
  reviewer reads with this file on `main`.
