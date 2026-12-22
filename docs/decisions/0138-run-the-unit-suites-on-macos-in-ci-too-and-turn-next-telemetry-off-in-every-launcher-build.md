# 138. Run the unit suites on macOS in CI too, and turn Next telemetry off in every launcher build

- **Status:** Amended by [#146](0146-ci-also-runs-the-unit-suites-on-node-22-and-builds-and-boots-the-mcp-servers-on-macos.md), [#165](0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md), [#170](0170-run-ci-on-linux-only.md)
- **Date:** 2026-11-29
- **Area:** CI and process
- **Amends:** [#95](0095-start-every-ci-job-at-once-and-cut-the-test.md)
- **Since then:** The macOS job also builds and boots the MCP servers, and a Node 22 job sits beside it ([#146](0146-ci-also-runs-the-unit-suites-on-node-22-and-builds-and-boots-the-mcp-servers-on-macos.md)). `unit-macos` waits for the `changes` job and is skipped for a pull request to main that changes only documents ([#165](0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md)). The `unit-macos` job is gone: CI runs on Linux only. The launcher and telemetry parts still hold ([#170](0170-run-ci-on-linux-only.md)).

**Context.** macOS is the only platform real bank syncs have run on, yet CI ran only on Linux, so a macOS-only break (a path, a missing tool, a case-insensitive file system) was found by the owner, not by a check. The Linux launcher also opened the browser with the macOS `open` command only. Separately, Next.js sends anonymous telemetry unless told not to: CI and the demo launcher already set `NEXT_TELEMETRY_DISABLED`, but `npm run app` did not, so the build and server of an app that holds bank credentials in memory could phone home.

**Decision.**

- `ci.yml` has a fourth job, `unit-macos`, on `macos-latest`: checkout, Node from `.nvmrc`, `npm ci`, `npm test`. No `needs:`, a bounded `timeout-minutes`, and every action SHA-pinned like the other jobs. It runs the unit suites only: no coverage run, no Playwright, and no gitleaks (the pinned binary is the Linux build, and `unit-gates` scans the same tree). `src/ci/ci-gates.test.ts` fails when the job is missing, is not on a macOS runner, or runs no `npm test`.
- The launcher opens the browser with `open` on macOS and `xdg-open` on Linux. On any other platform it runs nothing and prints the address. A missing opener prints the address too. The command is an argv, never a shell string.
- `src/launcher/next-env.ts` holds the one variable and `withNextTelemetryOff`. `scripts/app.ts` passes it to the build and to `next start`, and the demo plan uses the same constant. The plain `npm run build` and `npm run dev:web` do not set it: a cross-platform script env needs a dependency or a shell hack, so those two are documented instead.

**Alternatives considered.**

- Run the whole `unit-gates` job on macOS: the gitleaks step is Linux-only and macOS minutes cost about ten times Linux's, so the coverage and UTC legs stay on Linux.
- Put a macOS leg in the e2e job: Playwright browsers and the e2e servers are the slowest and costliest part; the unit suites are what a platform difference breaks.
- Set telemetry through `cross-env` in the `package.json` scripts: a new dependency for a variable the launcher already controls. None recorded for a `next.config.ts` setting, which Next does not offer for telemetry.

**Consequences.**

- The merge gate is `unit-gates`, `unit-utc`, `unit-macos` and `e2e`; a macOS-only failure now blocks a merge.
- Each CI run bills one more macOS job, at a premium rate.
- A developer who runs `npm run build` or `npm run dev:web` directly still sends Next's telemetry unless they set the variable themselves.
- Real bank syncs on Linux remain untested; Windows remains unsupported.
