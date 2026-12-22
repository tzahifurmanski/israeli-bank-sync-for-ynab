# 165. Skip the heavy CI jobs when a pull request changes only documents

- **Status:** Amended by [#166](0166-run-ci-on-pull-requests-only-not-after-a-merge.md), [#171](0171-run-ci-on-linux-only.md)
- **Date:** 2026-12-22
- **Area:** CI and process
- **Amends:** [#30](0030-cut-ci-cost-on-the-review-workflow-do-not-path-gate.md), [#95](0095-start-every-ci-job-at-once-and-cut-the-test.md), [#98](0098-run-ci-on-every-change-and-drop-the-docs-only.md), [#138](0138-run-the-unit-suites-on-macos-in-ci-too-and-turn-next-telemetry-off-in-every-launcher-build.md), [#146](0146-ci-also-runs-the-unit-suites-on-node-22-and-builds-and-boots-the-mcp-servers-on-macos.md)
- **Since then:** `ci.yml` no longer runs on a push to `main`, so nothing after the merge backs up a wrong skip ([#166](0166-run-ci-on-pull-requests-only-not-after-a-merge.md)). `unit-macos` is gone, so `ci.yml` has five jobs and the merge gate names four ([#171](0171-run-ci-on-linux-only.md)).

**Context.** PR #46 regenerated the README's images and changed the script that takes them, and all five CI jobs ran. It waited 803 s, 604 s of them for a macOS runner to become free. The other four jobs could have added very little to `unit-gates`, which runs every unit suite, `src/ci` included: at most a guard that fails only on macOS, in UTC or on Node 22. The end-to-end suite reads no document.

Decisions 30, 95 and 98 turned path gating down on cost: a gate job is paid for on every run, and docs-only changes are rare. That arithmetic has not changed much. The reason to do it now is the wait, not the minutes: a documentation change should not queue for a macOS runner or depend on an end-to-end run.

**What it is worth**, from the job timestamps in the GitHub API. "Took" is from the creation of the jobs to the end of the last one; "would take" ends with `unit-gates`.

| pull request | took | would take | saved |
|---|---|---|---|
| #46 | 803 s | 204 s | 599 s |
| #4 | 273 s | 182 s | 91 s |
| #2 | 271 s | 233 s | 38 s |
| total | | | 728 s, about 12 min |

- These are the only 3 of the 33 changes merged since the first public commit that would skip.
- Every other run waits for `changes` first. That is **estimated** at 15 s and has not been measured. One run for each of the other 30 changes costs 30 × 15 s = 450 s, about 7.5 min. The 33 pull requests had 68 CI runs, so the other 65 runs cost 65 × 15 s = 975 s, about 16 min.
- The net is about zero, somewhere between 5 minutes saved and 4 minutes lost over 33 changes, and most of the saving is one queued runner.

**Decision.**

- `ci.yml` has a sixth job, `changes`, on Ubuntu with a 5-minute cap and no install. It runs only for a pull request to `main`. It sets `docs_only=true` when every changed path matches `*.md`, `docs/*`, `scripts/demo-screenshots.ts` or `scripts/demo-recording.ts`. These are shell patterns, so `*` also crosses `/`.
- `unit-utc`, `unit-node22`, `unit-macos` and `e2e` have `needs: changes` and run unless `docs_only` is `true`. `unit-gates` has neither `needs:` nor `if:`: it holds the secret scan, lint, the type check and the tests that read the documents and the images.
- **Every doubtful case runs the jobs**, because GitHub reads a skipped job as passed:
  - The condition starts with `!cancelled()`. Without a status function GitHub adds `success()`, and a failed or skipped `changes` would then skip the heavy jobs.
  - A push to `main` and a `workflow_dispatch` skip `changes`, so its output is empty and every job their triggers allow runs.
  - A pull request to another branch skips `changes` too. Retargeting it to `main` starts no new run, so a skip earned there would carry over.
  - The script requires a merge commit and diffs it with its first parent. It writes the list to a file, so a failing `git diff` fails the step. It uses `--no-renames`, so code moved into `docs/` counts as code, and NUL-separated unquoted names, the trap decision 95 records. An empty list runs everything, and the output is written last.
- `src/ci/ci-gates.test.ts` pins the exact `needs` and `if:` of every job, and the whole `changes` job: its keys, its checkout and its script, so the exact skip list too. It runs the script from `ci.yml` on real merge commits. `src/ci/workflow-guards.test.ts` holds the set of six jobs.
- The merge gate still names the five jobs. A skipped heavy job counts only when `changes` is green.

**Alternatives considered.**

- A `paths` filter on the workflow: `main` requires the five checks, and a workflow that never starts leaves them pending, so the pull request could not merge. It would also skip `src/ci`.
- A filter per area of the code: most changes touch several areas (decision 30), and each filter is another way to skip a test that mattered.
- Adding `scripts/demo-browser.ts` to the list: left out, so a change to it runs everything.
- Leaving CI as it was: the cheapest to keep, and by the numbers above no slower on average.

**Consequences.**

- A documentation pull request waits for `unit-gates` alone.
- Given up: a documentation change that breaks a `src/ci` guard only on macOS, in UTC or on Node 22 shows on the push to `main`, not on the pull request.
- A skip is valid only against the `main` it was computed on. If code in a branch also reached `main` through another pull request and is later reverted there, the branch's earlier docs-only skip no longer holds. The ruleset does not force a new run, so merging `main` into the branch before merging it, which the merge gate already asks for, is what covers this.
- Every other pull request waits a little longer, for `changes`.
- Remove the gate if it ever misclassifies a pull request, or if its upkeep grows.
