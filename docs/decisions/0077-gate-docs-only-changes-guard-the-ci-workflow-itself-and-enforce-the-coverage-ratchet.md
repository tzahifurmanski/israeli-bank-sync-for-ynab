# 77. Gate docs-only changes, guard the CI workflow itself, and enforce the coverage ratchet

- **Status:** Amended by [#95](0095-start-every-ci-job-at-once-and-cut-the-test.md), [#98](0098-run-ci-on-every-change-and-drop-the-docs-only.md)
- **Date:** 2026-10-06
- **Area:** CI and process
- **Since then:** `ci-gates.test.ts` now pins that no `ci.yml` job declares `needs` (the UTC leg is its own job), and docs-guards skips its tests on a mixed PR, where ci.yml runs `src/ci` anyway ([#95](0095-start-every-ci-job-at-once-and-cut-the-test.md)). Then `ci.yml` lost its `paths-ignore` and `docs-guards.yml` was deleted: every change runs `ci.yml`, because docs-only changes had become rare ([#98](0098-run-ci-on-every-change-and-drop-the-docs-only.md)).

**Context.** Three rules about CI were held by nothing (YNA-160, YNA-126):

- **Docs-only pull requests ran no check at all.** `ci.yml` ignores `**.md`, `docs/**` and `design_handoff_ynab_sync/**`, with a comment saying such a change has no gate that can fail. That was true until [#67](0067-keep-one-file-per-decision-and-guard-the-docs-with-a-test.md) added `src/ci/docs-guards.test.ts`, which checks the decision files against the index, every relative link, the module map and the route table. Those tests ran only inside the job that was skipped. A docs-only change could break them and merge with nothing red; the failure then appeared on somebody else's code change.
- **Nothing guarded `ci.yml`.** The guard test pinned the two Claude workflows. Deleting the coverage step, the e2e job or the flaky-test setting from the main workflow would not have failed a test.
- **The coverage ratchet was a sentence.** The rule is that each suite's thresholds sit at measured minus one, rounded down, and never go down without a decision. In practice they drifted below measured for months. A ticket asking for one ratchet was cancelled with "on the next web PR", and about 48 pull requests later it had not happened.

Two smaller things were wrong in what was measured. The web suite counted its scenario harness, about 1,100 lines of test code, as covered source, and the root suite counted one test-support file the same way. And the whole job was pinned to Israel time by a comment that was no longer true: the day arithmetic uses UTC maths or a formatter pinned to Asia/Jerusalem, and no host-local accessor.

**Decision.**
1. **A second, small workflow gates what the first one skips.** `docs-guards.yml` runs the `src/ci` tests, triggered by exactly the paths `ci.yml` ignores. A guard test fails when the two path sets differ in either direction, so every change runs at least one of the two workflows. `ci.yml` itself stays as [#30](0030-cut-ci-cost-on-the-review-workflow-do-not-path-gate.md) left it.
2. **The main workflow is guarded.** `src/ci/ci-gates.test.ts` fails when `ci.yml` stops running the lint, the type check, the format check, either coverage-gated test run, the drift check, the UTC leg or the build, when the e2e job or its dependency on the unit job goes missing, when a job loses its bounded timeout, or when `web/playwright.config.ts` stops setting `failOnFlakyTests` and `forbidOnly` in CI. It matches what a step runs, not what it is called.
3. **The ratchet is checked.** Every suite also writes a machine-readable coverage summary. `npm run coverage:drift` reads the four summaries and the four configs' own thresholds and fails when any measured value is more than two points above its threshold, naming the value to set. A value below its threshold is already failed by the test runner. CI runs the check after the coverage steps.
4. **Test support is not source.** `web/src/scenarios/harness/**` and `src/ci/instructions-trim-test-support.ts` are excluded from coverage.
5. **Thresholds re-set from the new measurement**, statements / branches / functions / lines:

   | Suite | Before | Measured | Now |
   |---|---|---|---|
   | root | 97 / 92 / 97 / 98 | 98.6 / 94.3 / 98.9 / 99.2 | 97 / 93 / 97 / 98 |
   | israeli-banks | 96 / 83 / 98 / 96 | 98.4 / 88.0 / 100 / 99.2 | 97 / 86 / 99 / 98 |
   | ynab | 99 / 95 / 99 / 99 | 100 / 96.1 / 100 / 100 | unchanged |
   | web | 90 / 85 / 85 / 91 | 92.6 / 88.5 / 87.6 / 94.2 | 91 / 87 / 86 / 93 |

   **No threshold goes down.** The table is the measurement on the merged tree, taken after the other pull requests of the same day had landed. On this branch alone, web functions measured 86.41 with the harness counted and 85.03 without it, which would have lowered that threshold from 85 to 84: test code left the denominator, and no product code lost coverage. The tests those pull requests added lifted the measurement to 87.63 first, so the threshold goes up to 86. The drift check named all four web values when the branches were combined, which is the "green alone and red together" case under Consequences.
6. **A second run under UTC.** The unit suites run once more without coverage with `TZ=UTC`. They were measured green under UTC and under America/Los_Angeles before the leg was added. The coverage-gated run stays on Israel time, the zone the app runs in.

**Alternatives considered.**
- Remove the path filter and run the whole of `ci.yml` on docs changes. Rejected: about fifteen runner-minutes, most of them an e2e run, to check a markdown link. [#30](0030-cut-ci-cost-on-the-review-workflow-do-not-path-gate.md) explains why the minutes matter.
- A drift check that only warns. Rejected: a warning is what the ratchet already was.
- Per-file thresholds. Not done: they would catch a hole that a total hides, but they need a decision on which files, and the totals had first to be made honest.
- Test the three review components that sit at 0%, and narrow the exclusion of `page.tsx` files. Left in YNA-126.

**Consequences.**
- A pull request that adds tests and lifts a suite more than two points above its threshold fails CI until the threshold is raised in the same pull request. That is the point: the ratchet moves when coverage does.
- Several pull requests that each add tests can be green alone and red together. Whoever merges last raises the threshold.
- A docs-only pull request now shows a check that can fail, and takes about a minute and a half.
- The two path lists must be edited together. The guard test says so when they are not.
- The 10 minute timeout of the docs workflow and the cost of the UTC leg were estimated from local runs, not measured on a runner.
