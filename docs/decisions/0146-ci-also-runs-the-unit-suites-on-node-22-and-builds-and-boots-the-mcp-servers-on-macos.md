# 146. CI also runs the unit suites on Node 22 and builds and boots the MCP servers on macOS

- **Status:** Amended by [#165](0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md), [#170](0170-run-ci-on-linux-only.md)
- **Date:** 2026-11-29
- **Area:** CI and process
- **Amends:** [#138](0138-run-the-unit-suites-on-macos-in-ci-too-and-turn-next-telemetry-off-in-every-launcher-build.md)
- **Since then:** `ci.yml` has a sixth job, `changes`. `unit-node22` and `unit-macos` wait for it and are skipped for a pull request to main that changes only documents ([#165](0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md)). The macOS job, with its build and MCP boots, is gone. The Node 22 job stays ([#170](0170-run-ci-on-linux-only.md)).

**Context.** `package.json` declares Node 22 as the minimum, but every CI job ran the `.nvmrc` Node (26), so a newer-Node-only API could pass CI and fail for a user on 22. The `unit-macos` job from decision 138 ran only the unit suites, so a macOS-only build break or a built MCP server that fails to boot there was found by the owner. Separately, the guard test that parses every web source file for a server action timed out once on a loaded runner under the 5 s default.

**Decision.**

- `ci.yml` has a fifth job, `unit-node22`, on Ubuntu with `setup-node` pinned to `22`: `npm ci` and `npm test`. The unit suites were run once on Node 22.23 before this change and all passed (root suites and web). `src/ci/ci-gates.test.ts` reads the major from `engines.node`, so raising `engines` fails the guard until the job follows.
- `unit-macos` also runs `npm run build` and boots the three built MCP servers. macOS has no `timeout`, so each boot runs under `perl -e 'alarm 20; exec @ARGV'`. Its `timeout-minutes` rises from 25 to 35 for the build. The guard holds the build and the boots, in that order, for this job too.
- The server-action guard skips the parse for a file that does not contain the words `use server` (about 155 ms down to 11 ms) and carries a 60 s limit. It checks correctness, not speed.
- Every job keeps its bounded timeout, SHA-pinned actions, `contents: read`, no persisted checkout token, no `needs:` and no path filter. `src/ci/workflow-guards.test.ts` holds the set of five jobs and one pinned `setup-node` in each.

**Alternatives considered.**

- A matrix over Node versions on `unit-gates`: it would repeat the gitleaks scan and the coverage runs for no new information.
- Run the full `unit-gates` steps on 22: the coverage thresholds are measured on one Node, and the lint, format and typecheck results do not depend on it.
- Install coreutils on the macOS runner for `timeout`: an extra install step and a dependency on the runner image; perl ships with macOS.

**Consequences.**

- The merge gate is `unit-gates`, `unit-utc`, `unit-node22`, `unit-macos` and `e2e`.
- One more Linux job and a longer macOS job bill on every run.
- Raising `engines.node` means changing the `unit-node22` pin in the same change.
