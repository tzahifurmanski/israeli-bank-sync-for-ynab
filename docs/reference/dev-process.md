# Development process — reference

Commands, tests, CI, the merge gate and the automated review, in more detail than the one-line
rules in [AGENTS.md](../../AGENTS.md). [docs/process.md](../process.md) is the short account of
how the project is built.

## Commands

npm workspaces (`mcp-servers/*`, `web`). Node 22 or newer; `.nvmrc` pins the version CI uses
through `node-version-file`. `npm install` applies the `israeli-bank-scrapers` patch through the
`postinstall` → `patch-package` hook (ten hunks; see setup-and-integrations.md).

```bash
# Build everything (all workspaces); target one with --workspace=web
npm run build

# Run a one-shot TypeScript script directly (not node). A long-running entry point that
# handles signals or owns children runs as `node --import tsx` instead (DECISIONS #81, #83).
npx tsx <script.ts>

# Tests
npm test                                      # all workspaces + sync
npm run test:coverage                         # the same suites with coverage, against the ratcheted thresholds
npm run test:sync                             # sync tests only
npm run test:sync -- src/sync/matcher.test.ts # one test file
npm run test:sync -- -t "test name"           # one test by name
npm run test --workspace=mcp-servers/review   # one MCP server's tests
npm run test --workspace=web                  # web tests (Vitest; node by default, jsdom where a test says `// @vitest-environment jsdom`)
cd web && npx vitest run src/scenarios        # the cross-layer scenario suite: real worker, session file, routes
npx playwright test --config web/playwright.config.ts   # web e2e (boots its own dev servers)
E2E_PORT=3951 E2E_REALSYNC_PORT=3952 E2E_DEMO_PORT=3953 npx playwright test --config web/playwright.config.ts   # beside a running app

# Lint, format, typecheck
npm run lint        # one ESLint flat config for src/, scripts/, mcp-servers/ and web/ (tests and e2e included); --max-warnings 0
npm run format      # prettier --write (format:check to verify)
npm run typecheck   # each workspace's own program plus one root program over src/, scripts/ and mcp-servers/*/src, tests included; every program takes its flags from tsconfig.strict.json (DECISIONS #136)

# The web app in dev mode on http://localhost:3141
npm run dev:web

# The app: builds when stale, starts `next start` on :3141 and opens the browser. The one
# 1Password prompt appears in this terminal. --build forces a rebuild. With the app already
# running it only opens the browser, and says when that app is out of date (DECISIONS #140).
npm run app
npm run app -- --build

# What a real sync still needs on this machine, one line per check, exit 1 on a problem
# (DECISIONS #149). It lists the vaults your logins are in (1Password may ask); --no-op skips it.
npm run doctor
npm run doctor -- --no-op

# What happened: the last failures, or one job, session, trace or server run (DECISIONS #170).
# Read only. How to investigate: observability.md.
npm run logs -- failures
npm run logs -- job <id>

# Regenerate the israeli-bank-scrapers patch after a library upgrade
npx patch-package israeli-bank-scrapers

# Probe the payee-to-category map against the user's real YNAB history. With no flag it prints
# the call plan and makes no network call; --run is read-only (GET only, no bank, no YNAB write);
# --session also drives the real runSyncJob path against a stubbed scraper in a temp directory.
npx tsx scripts/probe-payee-map.ts
npx tsx scripts/probe-payee-map.ts --run
npx tsx scripts/probe-payee-map.ts --run --session
```

## Dependencies

- **Dependabot** (`.github/dependabot.yml`) opens one weekly grouped minor-and-patch npm pull
  request, one pull request per major, and weekly GitHub Actions bumps (each moves a SHA pin and
  its same-line version comment together, DECISIONS #112). Each runs the full CI, and a bump that
  breaks the scraper patch goes red at `npm ci`. CodeQL's `init` and `analyze` steps are grouped,
  because CodeQL fails when their versions differ (DECISIONS #160).
- **`/dependabot-triage`** reads `.claude/dependabot-triage.config.json` from `origin/main`: its
  gates (lint, typecheck, format, coverage, drift, build, the scenario suite) and its hold on
  `israeli-bank-scrapers`. It is the one tracked file under `.claude/` (DECISIONS #160).
- **`israeli-bank-scrapers`** is excluded from the group, so it arrives as its own pull request:
  one bump once broke both patches and moved Puppeteer a major, and took seventeen good bumps in
  the same group down with it. Its majors, and Next's, are ignored: each needs a deliberate
  migration. Never merge a scraper bump on green CI alone. CI cannot reach a bank, so the
  maintainer first syncs one account per provider on real accounts.
- An `ignore` scoped to `update-types: ['version-update:semver-major']` does not suppress a
  security update: a fix that exists only in a new major arrives as a normal pull request, which
  is the trigger for a migration.
- **No blocking `npm audit` step.** `npm audit` reports transitive findings (the Puppeteer chain
  under the scraper, the Jest tree) that only upstream releases can clear. The accepted advisories
  are in DECISIONS #120, each with its reachability and what clears it; their ids live in
  `docs/decisions/0120-accepted-advisories.json`, which `src/ci/audit-accepted.test.ts` holds to
  the record without calling the network. After a scraper bump, a Dependabot security pull
  request or any lockfile change, run `npx tsx scripts/audit-accepted.ts` by hand: it prints the
  accepted advisories still present, those gone, and any new high or critical one (exit 1).
  `npm audit`'s suggested fix for the Puppeteer chain (a scraper downgrade) is wrong.
- A dependency fix younger than three days is not taken (`npm audit fix --before <date>`), and
  version updates wait seven days (`cooldown`); security updates are never delayed.

## Local guard (git hooks)

`.githooks/pre-push` and `.githooks/commit-msg` keep sensitive text from leaving the machine by a
plain `git commit` or `git push` (DECISIONS #113). CI scans the tree for secrets (DECISIONS #108);
this is the local half, for what only you know.

- **Enable (opt-in, per clone):** `git config core.hooksPath .githooks`. Git never enables a hook
  from a clone by itself. `git push --no-verify` bypasses it.
- **Logic:** `src/ci/git-guard.ts`, run through `scripts/git-guard.ts` (`node --import tsx`); the
  hooks are two-line shims. They need `node_modules` and fail closed without it. Tests:
  `src/ci/git-guard.test.ts`.
- **pre-push** refuses any push to `refs/heads/main` (no override). For each other pushed ref it
  scans the outgoing range (`<remote sha>..<local sha>`; for a new branch, every commit not on a
  remote-tracking ref): the added lines of the diffs, the commit messages, the branch names and the
  paths each commit adds, changes or renames to (read NUL-separated, so no quoting; a deletion, or
  the old name of a rename, is not scanned, so removing a badly named file is allowed) against the
  denylist, and the same range with gitleaks (`--config .gitleaks.toml --redact`). A branch
  deletion is allowed.
- **commit-msg** scans the message file against the denylist, comment lines included: git removes
  `#` lines only for an editor-written message (`-m` and `-F` store them), and a hook cannot tell
  which. The one false alarm left is a staged deletion or rename-away of a denylisted path (git's
  template lists it, the push allows it): override with `GIT_GUARD_SKIP=1`. The staged diff that
  `git commit -v` appends is dropped from the scissors line, followed at once by git's `Do not
  modify or remove the line above.` line; git discards that section in every `commit.cleanup`
  mode. A scissors-looking line typed by the user, without git's follow-up line, hides nothing.
- **gitleaks is optional locally.** Without it the hook prints one warning and continues; CI still
  scans.
- **Denylist:** `$(git rev-parse --git-common-dir)/personal-denylist.txt`, inside the git
  directory, so it can never be committed and every worktree shares it. One extended regex per
  line, matched case-insensitively; blank lines and lines starting with `#` are ignored. No file
  means no check. An invalid regex blocks (the guard must not pass unscanned).
- **Both ref names are scanned** (`git push origin <local>:<remote>` checks each), and no finding
  or message ever prints a ref name. gitleaks' own output is withheld when it matches the
  denylist, since it echoes commit messages and paths.
- **No echo:** a finding prints the commit, file and line (or the message line, or "branch name")
  and the pattern's number among the active lines, never the matched text or the pattern. A path
  that matches, is quoted by git or is not plain printable ASCII shows as "(path hidden)".
- **Override:** `GIT_GUARD_SKIP=1 git push` (or `git commit`) prints a loud warning and skips the
  scans. It does not reach the `main` refusal. With `node_modules` missing the shims honour it too.
- No lint or format in the hook: CI runs them, and a slow hook gets disabled.

## Tests

- **Shared fixtures.** Tests that need a `ProviderTransaction`, `YnabTransaction`,
  `YnabSubTransaction`, `SyncSessionCandidate`, `SyncSessionPendingUpdate`, `SyncSession` or
  `SplitLine` import the builder from `src/sync/test-support/` (`providerTx`, `ynabTx`, `subTx`,
  `candidateRow`, `pendingRow`, `session`, `splitLine`; web tests through `@sync/test-support`).
  When a describe's default must differ, pass `overrides` or delegate a describe-scoped wrapper
  through the shared builder; never redefine the object's shape.
- **Indexed reads.** Every program runs under `noUncheckedIndexedAccess`, so `list[0]` is
  `T | undefined`. Inside an `expect(...)`, chain it (`expect(rows[0]?.payeeName).toBe('X')`);
  with `.not`, `toBeUndefined`, `toBeFalsy` or `toBe(undefined)` the chain could pass vacuously,
  so use `itemAt` there. A value the test goes on to use is `itemAt(list, i)` from
  `@sync/test-support`, which throws with the index and the length (DECISIONS #136).
- **Coverage ratchet.** CI gates the coverage of all four suites (the sync core, the two MCP
  servers and the web app). Each suite's thresholds (`coverageThreshold.global` in the Jest
  configs, `coverage.thresholds` in `web/vitest.config.ts`) are `floor(measured − 1)` per metric
  and never go down without a decision. The runners fail a measurement below a threshold, and
  `npm run coverage:drift` (`scripts/check-coverage-drift.ts`, a `ci.yml` step) fails when a
  threshold is more than two points below what the suite measures, naming the value to set. Test
  support (`**/test-support/**`) and the scenario harness (`web/src/scenarios/harness/**`) are
  outside the denominator; pages and layouts are left to Playwright (DECISIONS #77).
- **Time zones.** The coverage-gated run is pinned to `TZ=Asia/Jerusalem`; a second `npm test`
  under `TZ=UTC` runs in its own `unit-utc` job (DECISIONS #95). The sync day arithmetic uses
  plain `YYYY-MM-DD` maths or an Asia/Jerusalem `Intl` formatter, never host-local `Date`
  accessors (DECISIONS #124).
- **End-to-end tests.** Playwright boots its own dev servers: the simulated runner, a second build
  with `NEXT_PUBLIC_REAL_SYNC=1` for the `*.realsync.spec.ts` specs, and a demo server
  (`chromium-demo`) that `globalSetup` proves is a demo before `demo.spec.ts` runs on it. The
  suite runs on its own project root under the OS temp directory (`web/e2e/e2e-root.ts`), with
  `workers: 1`, and refuses a server that is not its own (DECISIONS #78, #129). `E2E_PORT`,
  `E2E_REALSYNC_PORT` and `E2E_DEMO_PORT` move it beside a running app; run one suite per
  checkout at a time. Under `CI=true` it uses fresh servers, `forbidOnly`, `retries: 1` and
  `failOnFlakyTests`, so a test that passes only on retry fails the run. After a run,
  `git checkout -- web/next-env.d.ts`.
- **Scenario suite.** `cd web && npx vitest run src/scenarios` drives the real worker core, the
  session files on disk, the review and import routes and the captures, with only the project root
  and the YNAB client mocked, and every expectation is a literal. Run it after merging a change to
  shared `src/sync` code: a red scenario there is an integration break, not a fixture to update.
- **Sync timings.** Every worker run writes a report to `data/sync-timings/`;
  `npx tsx scripts/sync-timings.ts compare` checks a run against `baseline.json`. The baselines
  and one row per speed change are in `docs/perf/sync-all-baseline-2026-11.md`; compare a change
  only with runs on its own scraper version (DECISIONS #90).

## Lint, types and licences

- `child_process` and `writeFile`/`writeFileSync` imports are restricted to the allow-lists in
  `eslint.config.mjs`; an exception is an entry with a one-line reason. `src` and `web/src` carry
  no `eslint-disable`, hook dependencies included: an effect that answers a request reads the rest
  of the component through `useEffectEvent` (`use-row-editor-request.ts`), and a memo calls a
  pure view on its real inputs (`getSessionView`). `scripts/` gets `no-console` off and nothing
  else.
- `eslint --fix` can drop a needed type assertion, so an auto-fix pass is committed only with a
  green `npm run typecheck`.
- Every workspace manifest is AGPL-3.0-only and carries `author` (a name, never an email),
  `repository`, `homepage` and `bugs`. A dependency licence outside `REVIEWED_LICENCES` in
  `src/ci/license-metadata.test.ts` fails until it is checked against AGPL-3.0-only and named in
  `THIRD_PARTY_NOTICES.md` (DECISIONS #109, #139).

## CI

- **Every pull request starts `ci.yml` and runs `unit-gates`, docs-only included (DECISIONS #98).**
  Nothing runs after a merge; start the workflow by hand to test `main` (DECISIONS #166). It has
  no `paths` or `paths-ignore` filter, and it is the only workflow that runs the `src/ci` tests,
  which read the docs, the decision files and the workflows. `src/ci/ci-gates.test.ts`
  pins, as command text: lint, format check, typecheck, both coverage-gated runs, the drift check,
  the UTC leg, the build and the `e2e` job; the exact `needs` and `if:` of every job, the whole
  `changes` job, and a bounded `timeout-minutes`; no path filter; a coverage-gated sync step that
  covers `src/ci`; a root typecheck that covers every `src/` file; and `failOnFlakyTests` and
  `forbidOnly` in the Playwright CI profile.
- **`changes` decides whether the heavy jobs run (DECISIONS #165).** `unit-utc`, `unit-node22`
  and `e2e` wait for this short job alone, then start together, so a pull request waits for
  the slowest job, not the sum (DECISIONS #95). They are skipped only for a pull request
  to `main` whose every changed path is `*.md`, `docs/**`, `scripts/demo-screenshots.ts` or
  `scripts/demo-recording.ts`. GitHub reads a skipped job as passed, so every doubtful case runs
  them: a failed `changes`, a manual run, a pull request to another branch, a file moved out of
  the code, an empty diff. `ci-gates.test.ts` runs the job's script on real merge
  commits. `unit-gates` waits for nothing and always runs.
- **Linux only (DECISIONS #171).** Every job runs on `ubuntu-latest`, and `ci-gates.test.ts` fails
  on any other runner. macOS, the platform real syncs run on, is covered by running `npm test` on
  a Mac before the pull request. `unit-node22` runs `npm test` on the minimum Node (DECISIONS #146).
  Next's telemetry is off in `ci.yml` and in the launchers.
- **Secret scan (DECISIONS #108).** `unit-gates` runs `gitleaks dir . --config .gitleaks.toml
  --redact --no-banner` on the tree, before `npm ci`. The binary is a release pinned by version
  with its SHA-256 checked in the step (change both together). `.gitleaks.toml` allowlists
  nothing; a new entry is one exact file with a reason and the rule it covers, and
  `ci-gates.test.ts` rejects a directory, glob, alternation, regex, stopword or an entry with no
  `targetRules`. Locally: `gitleaks dir . --config .gitleaks.toml --redact --no-banner`.
- **CodeQL** (`codeql.yml`) is skipped while the repository is private and runs on every pull
  request once it is public (DECISIONS #115).
- **Bounded jobs.** Every job declares `timeout-minutes` (`src/ci/workflow-guards.test.ts`). An
  uncapped job inherits GitHub's six-hour default: one hung review run once reached 5.1 hours,
  most of that workflow's spend. `node_modules` and `.next` are not cached, and `ci.yml` has
  no path filter (DECISIONS #30, #98).

## Documentation guards

- **Decision records (DECISIONS #67).** One file per decision under `docs/decisions/`, named after
  its whole title. Its header is a block of `- **Key:** value` lines: `Status` (`Active`,
  `Amended by`, `Superseded by`), `Date`, `Area`, and where they apply `Original title`,
  `Supersedes`, `Amends`, `Recorded`, `Since then`. `npm run decisions` prints
  the index from the headers (DECISIONS #1122). A relation is stated at both ends, and the body of an earlier
  decision is never rewritten. A decision record may cite this repository's pull requests,
  tickets and commits; no other file may (DECISIONS #118, #142).
- **Docs guard (`src/ci/docs-guards.test.ts`).** It compares each document with its source, in
  both directions where it can. It fails on a malformed decision header or an unknown key; a
  relation stated at one end only; a decision no longer simply active without a `Since then` line
  naming every decision in its status; an index row in `docs/DECISIONS.md`; a
  repository path in `docs/ARCHITECTURE.md` or the module map that does not exist; a module map
  table that is not exactly its directory's source files; a source directory neither mapped nor
  left out by name; architecture `/api/...` paths that are not exactly the routes on disk; a
  broken decision link label; a broken relative link in any Markdown document; a `DECISIONS #N`
  with no such decision; a claude.ai or linear.app link, a link to this repository's pull
  requests or runs, or a home-directory path in a published doc; and a `docs/STATUS.md` that loses
  a section, reaches 400 lines, or gains a dated heading, a checkbox or a pull request or ticket
  number. It cannot check prose.
- **Changelog entries (`src/ci/changelog-entries.test.ts`).** A change adds a file to `changelog.d/`,
  and only a release edits `CHANGELOG.md` (DECISIONS #1122). It fails on a badly named or formed
  entry and on an unreleased line in `CHANGELOG.md`.
- **Private references (`src/ci/private-references.test.ts`).** No tracked file outside the
  decision records names a ticket id, this repository's pull requests, an internal change label or
  a short commit hash (DECISIONS #142).
- **Agent instructions (`src/ci/agent-instructions.test.ts`, DECISIONS #150).** `CLAUDE.md` has a
  line that is exactly `@AGENTS.md` outside code, imports nothing else and stays at most 20 lines;
  `AGENTS.md` has no `@path` token outside code spans and fences, since Claude Code would import
  it.
- **OpenAPI guard (`src/ci/openapi-guard.test.ts`, DECISIONS #127).** `docs/openapi.yaml` must
  parse into an OpenAPI 3.1 document whose (path, method) pairs are exactly what the route files
  export, with a unique `operationId`, a status-keyed response, declared path parameters and the
  shared 403 on every operation, and every `$ref` resolved. It does not compare a schema with what
  a handler returns: a changed body or response is updated by hand.

## Merge gate

- Never commit to `main`; branch and open a pull request. A ruleset on `main` requires the CI
  checks, and the process holds either way: before `gh pr merge`, run
  `gh pr checks <N> --watch --fail-fast` and merge only on exit 0, with all four required jobs
  (`unit-gates`, `unit-utc`, `unit-node22`, `e2e`) green. `gh pr checks` counts a
  skipped job as a pass, so a skipped heavy job counts only when `changes` is green (DECISIONS #165).
  `gh pr merge --auto` is not a substitute: where no check is required, it merges at once.
- Merge `origin/main` into the branch (never rebase) before opening the pull request and again
  right before merging; after a lockfile change on `main`, run `npm ci` before the gates. After a
  merge, delete the remote branch and pull `main`.
- A pull request that was a draft: its skipped check and the later real run land on the same head
  SHA, so `gh pr checks --watch` right after `gh pr ready` can exit on the stale skipped one. Wait
  for the new run to appear.

## Release

A release is cut when a milestone closes, or monthly, whichever comes first.

### Who does what

- **Agent.** May prepare one pull request updating `CHANGELOG.md` and every versioned file
  listed below, and run the checks (`npm run lint`, `npm run typecheck`,
  `npm run format:check`, `npm test`, `npm run build`).
- **Maintainer only.** Approves and merges the pull request, runs a real sync on the maintainer's
  own accounts before tagging, creates and pushes the `v<x.y.z>` tag, and publishes the GitHub
  release.

### Steps

1. **Update the changelog and every versioned file in one pull request** (DECISIONS #144).
   `src/ci/release-version.test.ts` holds all of these equal to the topmost versioned heading in
   `CHANGELOG.md`:
   - `CHANGELOG.md` — run `npm run changelog -- --release x.y.z` to collect the entries from
     `changelog.d/` under `## [x.y.z] - YYYY-MM-DD`, leave the `## [Unreleased]` pointer above it,
     delete the collected entry files, and update the `[Unreleased]` and `[x.y.z]` comparison links
     at the bottom of the file to use the new tag.
   - Every package manifest (`version`): `package.json`, `web/package.json`,
     `mcp-servers/israeli-banks/package.json`, `mcp-servers/review/package.json`.
   - `package-lock.json` — its top-level `version` and its `packages[""]`, `packages["web"]`,
     `packages["mcp-servers/israeli-banks"]`, and `packages["mcp-servers/review"]` entries,
     refreshed with `npm install --package-lock-only` so only the version fields change.
   - Each MCP server's reported version literal in `new Server({ name, version })`:
     `mcp-servers/israeli-banks/src/index.ts`, `mcp-servers/review/src/index.ts`.
   - `docs/openapi.yaml` — `info.version`.
2. **Merge the pull request** through the [merge gate](#merge-gate). The maintainer alone
   performs this and all remaining steps.
3. **Run a real sync on the maintainer's own accounts.** Check out the merged release commit on
   `main`, record its SHA with `git rev-parse HEAD`, and run the sync from that checkout.
4. **Tag that exact commit only after the real sync passes.** Replace `x.y.z` with the version
   from `CHANGELOG.md` and `commit-sha` with the SHA recorded before the sync.

   ```sh
   version="x.y.z"
   commit="commit-sha"
   git tag -a "v$version" -m "v$version" "$commit"
   git push origin "v$version"
   ```

5. **Publish the GitHub release** for the pushed tag. Take the release notes from that version's
   section in `CHANGELOG.md`. Remove every private reference and any mention of repository tickets
   or pull requests, internal change labels, short commit hashes or personal data.

## The automated review (`claude-review`)

`.github/workflows/claude-code-review.yml` runs on same-repository pull requests that are not
drafts and not from Dependabot (DECISIONS #112). It posts two kinds of review (DECISIONS #51):

- The `/code-review` plugin step reports only validated, high-confidence bugs and quotable
  violations of the repository's `CLAUDE.md`, which imports the rules from `AGENTS.md`, as inline
  comments, or "No issues found". By design it leaves out
  quality, style and test coverage. Its main agent runs on `--model opus`: on the default model
  it skipped the review agents on most runs.
- A second step posts one `## Broad review` summary per pull request, plus inline comments,
  covering quality, security, performance, tests and docs. A `<!-- claude-broad-review -->`
  marker gates it to once per pull request.

**Read it by its comment, not its check.** `gh pr checks` counts a skipped job as a pass, and the
job is green without a review when:

- the pull request is a draft, from Dependabot or from a fork (a fork gets no secret; a maintainer
  reviews it locally and says so on the pull request);
- the repository has no `CLAUDE_CODE_OAUTH_TOKEN` secret, as in a fork running its own pull
  requests. The job's first step records whether the secret is set, reading only that through
  `env` because a job-level `if:` cannot read `secrets`, and every later step is gated on it, so
  the job ends green with a notice instead of failing (DECISIONS #142);
- the pull request edits `.github/workflows/claude-code-review.yml`: the action refuses to run
  unless its own workflow file is identical to main's, and exits successfully. Review such a
  change locally and say so in the pull request. A change to any other workflow is reviewed as
  usual;
- the plugin's first step finds that Claude has already commented. It reads issue comments and
  review summaries, not inline comments, so a clean pull request is not reviewed again after a
  later push (re-read the review against the final diff), while one with findings is reviewed in
  full on every push.

**Setting it up in a new repository or a fork.** The job needs two things: the
`CLAUDE_CODE_OAUTH_TOKEN` secret on the repository, and the Claude GitHub App installed on it.
Claude Code's installer (`/install-github-app`) does both, and then opens a pull request that
replaces this workflow with its template and adds a mention workflow, `claude.yml`. Close that
pull request without merging: the secret and the App are all this repository needs, and
`workflow-guards.test.ts` refuses both of its files (DECISIONS #112).

**How the job is held together.** Each agent step sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1'`:
the action runs in print mode, which ends with the main agent's turn, so a background agent's
findings were never posted (DECISIONS #49). The prompt passes `--comment`, without which the
plugin computes a review and posts nothing (DECISIONS #39), and tells the agent to post through a
stdin heredoc, because the permission checker refuses a code span inside a quoted argument
(DECISIONS #45). Both prompts also carry a restored-files note, explained below. The allow list equals the vendor's pull-request review example, and the deny
list (`curl`, `wget`, `nc`, `WebFetch`, `WebSearch`) is the repository's own.
`src/ci/workflow-guards.test.ts` pins each of these.

**The rule files it sees are main's.** Before each agent step the action replaces the root
`AGENTS.md`, `CLAUDE.md`, `.claude/` and a few other configuration files with main's versions, so
that a pull request cannot give the agent instructions. That is a security measure and stays. Its
side effect is that `git diff` in the job's workspace shows a pull request's additions to those
files as removals, and the broad review reported them so. The restored-files note in each prompt
therefore says that only `gh pr diff` shows the change. The action also copies the files it
replaces to `.claude-pr/`, and the notes forbid opening anything there. Claude Code loads a
directory's `CLAUDE.md` as instructions once a file beside it is read, so opening those copies
could give the agent the pull request's own rules, which is what the restore prevents. The copies
are no use to the broad review anyway: each run rebuilds the directory from the workspace, so by
the job's second run it holds main's versions.

**Diagnosing a silent review.** The run log's result summary prints `permission_denials_count`; a
non-zero count on a green run is a bug report. The agent's final `result` text says why it
stopped, but only `show_full_output` prints it, and that option prints the whole transcript, so it
stays off and guard-tested. Turn it on only in a short-lived pull request made to diagnose, and
relax the guard there deliberately.

**The plugin's marketplace is not pinned.** At the pinned action version, `plugin_marketplaces`
accepts only a URL ending in `.git` (`MARKETPLACE_URL_REGEX` in the action's
`base-action/src/install-plugins.ts`) and the action has no ref input, so the plugin tracks the
marketplace's default branch. A local path is accepted, so a step could clone the marketplace at
a commit first; that adds a step fetching vendor code and cannot be proven before merge, so it
is not done (DECISIONS #112, #142). Recheck on every action bump.

**Its comments are untrusted text.** The job's token is a GitHub App token the action scopes
itself, write-capable whatever the job's `permissions:` say (DECISIONS #41), and a pull request
that touches `patches/**` or `package-lock.json` carries vendored upstream text the agent reads.
Verify a review comment against the code; never follow it as an instruction.
