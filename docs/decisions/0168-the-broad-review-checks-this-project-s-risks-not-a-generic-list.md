# 168. The broad review checks this project's risks, not a generic list

- **Status:** Active
- **Date:** 2026-12-22
- **Area:** CI and process
- **Amends:** [#51](0051-run-the-plugin-review-on-opus-and-add-a-broad-review.md)

**Context.** The broad review's prompt took its focus areas from another repository
([#51](0051-run-the-plugin-review-on-opus-and-add-a-broad-review.md)): "clean code principles and
best practices", "ensure code is properly documented" and the like. An audit of the repository's
prompts found two problems with it. The general items ask for what a current model does without
being told, and none names what goes wrong in this project. And the prompt asked for `CLAUDE.md`
updates, although a rule goes into `AGENTS.md` and `CLAUDE.md` only imports it
([#150](0150-agents-md-is-the-rule-file-and-the-reference-docs-describe-the-present.md)).

**Decision.**

- The quality, performance, testing and documentation items name this project's risks: a duplicate
  import, a result that depends on row order, a row reaching YNAB without a person's approval,
  extra bank sign-ins, processes and files left behind, tests that would pass with the behaviour
  removed, and fixtures unlike what the bank or YNAB returns.
- The prompt names both files: `CLAUDE.md`, and the `AGENTS.md` it imports, which holds the rules.
  It asks that a new or changed rule is in `AGENTS.md`.
- The Security items, the model, the tools, the marker and the order of the steps stay as they were.

**Alternatives considered.**

- *Keep the general list.* It does no known harm, but it spends the reviewer's attention on
  advice that fits any repository.
- *Drop the list and rely on `AGENTS.md`.* The rules say what must hold; the list says where a
  reviewer should look first.
- *Rewrite the Security items too.* Left for a separate decision, because they are a safety check.

**Consequences.** The effect on reviews is not measured. The review action skips a pull request
that edits its own workflow, so the first proof is the next pull request that does not. If the
broad review then misses general problems it used to report, restore the item that covered them.
