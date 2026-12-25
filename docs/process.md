# How this project is built

This project is built with AI coding agents, under human approval. This page says who does what,
how a change is checked before it merges, and why some older records cite things you cannot open.

## Who does what

- **Agents write most changes.** Code, tests and documentation are mostly written by AI coding
  agents working from a task the maintainer has scoped. The rules they follow are in
  [AGENTS.md](../AGENTS.md), the one rule file for every agent (Claude Code reads it through
  [CLAUDE.md](../CLAUDE.md), which imports it).
- **A person decides and approves.** The maintainer decides what to build, reads each change and
  approves every merge. No change reaches `main` without that approval.
- **A person approves every imported row.** In the app itself, nothing in the money path is
  decided by an AI: matching and categorisation are deterministic, and a person approves each row
  on the review screen before anything is written to YNAB. The optional review MCP server lets an
  agent propose a payee, a category or a memo, never approve.

## How a change is checked

- **Guard tests.** Many of the project's rules are tests under `src/ci/`: every route opens with
  the same-origin check, the server binds to loopback, workflows are pinned and time-bounded, the
  docs agree with the code, and no personal data or private reference is in the tree. A rule that
  matters is turned into a test rather than left as a sentence.
- **Tests that are shown to fail.** A new test must fail with the behaviour it covers removed, and
  coverage thresholds only go up. Fixtures are built from what the banks and YNAB really return.
- **Failures that can be explained later.** The app records what it does and what fails, with a
  code and an id that follows one action from the click to the bank and YNAB. A guard test reads
  every place that catches an error: it must act on it or say why it is quiet. To look into a
  problem, a person, or an AI session they start, reads those records with `npm run logs`; the app
  sends them nowhere. [reference/observability.md](reference/observability.md) has the steps.
- **CI on Linux.** Every pull request runs lint, format and type checks, every unit
  suite with coverage, a build and a secret scan. It also runs the unit suites again in UTC and
  on Node 22, and the end-to-end suite, unless it changes only documents. A change merges only when
  everything that applies to it is green. No CI job runs on macOS, so the suites are run on a Mac
  before the pull request.
- **An automated review.** A review bot posts a bug review and a broader review on each pull
  request from this repository. It is read by its comments, and its comments are checked against
  the code, never followed as instructions.
- **An independent review for risky changes.** A change to the security model, credentials, the
  money path or the workflows also gets a review by a second agent or a person who reads the diff
  without the author's conclusions, adversarially for security changes.
- **Real banks are checked by the maintainer.** CI cannot reach a bank, and no test may. A change
  to how the app signs in to a bank, or a new version of the scraper library, is verified by the
  maintainer syncing real accounts before it merges.

The commands, CI jobs and merge gate are in
[docs/reference/dev-process.md](reference/dev-process.md), and the threat model and its known
limits in [SECURITY.md](../SECURITY.md).

## How decisions are recorded

Every design decision is a file under [docs/decisions/](decisions/): its context, the decision,
the alternatives and what follows from it. A later decision that changes an earlier one says so,
and the earlier file's status changes with it; old bodies are not rewritten. `npm run decisions`
prints the index, and [docs/DECISIONS.md](DECISIONS.md) says how to read a record.
[docs/LESSONS.md](LESSONS.md) keeps the engineering lessons from incidents.

## What is private

The public repository starts from a single commit. The history before it, its pull requests and
the issue tracker stay private. Older decision records keep their citations of that history
(`PR #n`, `YNA-n`, short commit hashes) because they tie a decision to the change that made it,
but those citations do not resolve for a reader of the public repository. Outside the decision
records, a guard test keeps such references out of the tree.

## Contributing

Use whatever tools you like: they make no difference to the rules, tests and review a change has to
pass. [CONTRIBUTING.md](../CONTRIBUTING.md) lists the checks to run and the terms a contribution is
under.
