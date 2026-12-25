# 171. Run CI on Linux only

- **Status:** Active
- **Date:** 2026-12-22
- **Area:** CI and process
- **Amends:** [#95](0095-start-every-ci-job-at-once-and-cut-the-test.md), [#132](0132-the-sync-worker-ends-itself-once-its-output-has-flushed.md), [#138](0138-run-the-unit-suites-on-macos-in-ci-too-and-turn-next-telemetry-off-in-every-launcher-build.md), [#146](0146-ci-also-runs-the-unit-suites-on-node-22-and-builds-and-boots-the-mcp-servers-on-macos.md), [#165](0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md)

**Context.** `unit-macos` was a required check, and GitHub often had no macOS runner for it. A job no runner picks up is cancelled after about 15 minutes, which holds the merge with no test having run. The maintainer asked whether the job could go.

Measured over the last 120 runs of `ci.yml` (2026-12-14 to 2026-12-22), from the job timestamps in the GitHub API, reruns included:

- 26 `unit-macos` jobs were cancelled at about 15 minutes without a runner. No Linux job was.
- 27 of the 91 that passed had waited more than 2 minutes for a runner first. The longest waits were 10 to 12 minutes.
- 3 failed on a real error, and Linux was red on the same commit each time. Two were the decision-number guard, which failed in every unit job. The third was the TypeScript 6 upgrade: macOS failed in the build, `unit-gates` at lint, before its own build.

The job ran the same unit tests (about 6,800), the same build and the same MCP boot check as `unit-gates`. One line in those tests was for macOS alone: `src/ci/worker-exit.test.ts` asserted only there that output was still queued when the worker asked to exit. Decision 132 took a Linux pipe for a blocking one. It is not: Node documents pipe writes as asynchronous on every POSIX system. The other macOS branches, such as the launcher's `open` command, take the platform as a parameter, so Linux tests them.

**Decision.**

- `ci.yml` has no `unit-macos` job, and nothing replaces it. `src/ci/ci-gates.test.ts` fails when any job runs on something other than `ubuntu-latest`, and `src/ci/workflow-guards.test.ts` holds the set of five jobs.
- `src/ci/worker-exit.test.ts` asserts the queued output on every platform.
- The required checks on `main` are `unit-gates`, `unit-utc`, `unit-node22` and `e2e`.
- macOS is covered by running `npm test` on a Mac before a pull request, where the maintainer develops and the app runs. The code and tests that serve a Mac stay.

**Alternatives considered.**

- A macOS job with only the macOS checks: there is no such check left, and the job would wait for the same runners.
- Keep the job but not require it: it would still queue on every pull request, and a red or cancelled check nobody has to read is soon ignored.
- A macOS job on a schedule or started by hand: more to maintain, for a job that found nothing Linux missed.

**Consequences.**

- A pull request no longer waits for a macOS runner.
- Given up: a macOS-only break in a pull request nobody ran on a Mac, most likely a dependency update with a different binary per platform, shows at the next install, build or test run on a Mac.
- Real bank syncs still run only on macOS, and no CI job ever covered them.
- Look at this again if a macOS-only break reaches `main`.
