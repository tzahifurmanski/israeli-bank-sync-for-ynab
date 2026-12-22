# 166. Run CI on pull requests only, not after a merge

- **Status:** Active
- **Date:** 2026-12-22
- **Area:** CI and process
- **Amends:** [#98](0098-run-ci-on-every-change-and-drop-the-docs-only.md), [#165](0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md)

**Context.** `ci.yml` also ran on every push to `main`: the unit jobs, but not the end-to-end suite. Every change reaches `main` through a pull request whose checks are required, so that run mostly tested the same code a second time. It also queued for a macOS runner, and a job no runner picks up is cancelled and leaves `main` red with no test having failed. Decision 165 had kept the run as a backstop for a wrong skip. The maintainer asked for it to stop.

**Decision.** `ci.yml` runs on `pull_request`, and on `workflow_dispatch` for a run started by hand. It has no `push` trigger. `src/ci/ci-gates.test.ts` fails on any other trigger. The end-to-end job's own event condition is gone, because it now excludes nothing. The CI badge leaves the README: it shows the default branch, whose status would stay frozen at its last run.

CodeQL keeps its run on `main` and its weekly one ([#115](0115-publish-a-security-policy-and-scan-with-codeql-once-public.md)): code scanning compares a pull request with the results for `main`.

**Alternatives considered.**

- Keep the run on `main` as a backstop: turned down as repeated work.
- Require branches to be up to date before merging: it would close the first gap below on the server, at the cost of a new CI run for every open pull request after each merge. Not taken here.

**Consequences.**

- Two pull requests that pass alone and break together are not caught at the merge. Merging `main` into the branch right before merging, and waiting for its checks, is what covers this, so that rule matters more now.
- A documentation change that breaks a `src/ci` guard only on macOS, in UTC or on Node 22 is no longer seen on `main`, as decision 165 had it. It shows on the next pull request that runs those jobs.
- The npm caches that pull requests share were saved by the runs on `main`. A pull request cannot read another's cache, so after a lockfile change each one downloads the packages on its first run. The cost has not been measured.
- To test `main` itself, start the workflow by hand. That runs every job.
