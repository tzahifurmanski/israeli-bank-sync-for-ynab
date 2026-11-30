# 140. The launcher says when the running app or install lags the checkout

- **Status:** Active
- **Date:** 2026-11-29
- **Area:** Product and architecture
- **Amends:** [#93](0093-a-changed-patch-invalidates-the-web-build-cache.md)

**Context.** YNA-163. After a `git pull`, `npm run app` found the old server still answering on
port 3141, opened the browser and exited: the owner went on using the old code with no warning,
because nothing in the app said which code it was built from. Four smaller gaps sat beside it.
The rebuild rule watched neither `patches/` nor `.nvmrc`. A pulled `package-lock.json` made the
launcher rebuild, but nothing ran or asked for `npm install`, so a stale `node_modules` showed up
as a failed build or an old dependency. Nothing compared the running Node with `engines`. And the
README had no update steps.

**Decision.**
1. **A build stamp.** When webpack compiles the server, `web/next.config.ts` makes one stamp per
   process (`makeBuildStamp`, `src/sync/build-stamp.ts`): the checkout's commit and the time the
   build started, or `{ kind: 'dev' }` under `next dev`. It inlines it with `DefinePlugin` as the
   global `__YNAB_SYNC_BUILD_STAMP__`, which `web/src/lib/app-build.ts` reads. A global, not an
   environment variable, so nothing at run time can set it. The commit comes from
   `src/launcher/git-head.ts`: one `git rev-parse --show-toplevel HEAD`, argv only, 5 s bound,
   every `GIT_` variable dropped. It is null when there is no git, no commit, or when the checkout
   is not the top of its own repository (a tarball unpacked inside some other repository).
   Measured: a rebuild on a warm webpack cache carries the new stamp, so the cache never serves
   an old commit.
2. **The status route carries it.** `GET /api/credentials/status` adds `build` (the stamp), the
   route the launcher already probes. A commit and a time: no path, no secret. Still a GET that
   changes nothing, behind `requireSameOrigin`, `no-store`.
3. **The launcher compares.** `attachToRunningApp` (`src/launcher/running-app.ts`) runs
   `scripts/app.ts`'s first step. When this app answers, `judgeRunningApp`
   (`src/launcher/update-notice.ts`) decides:
   - no `build` field: an app from before stamps, so older than this checkout;
   - a commit on both sides, the same: current. Uncommitted edits made after the build are not
     seen, by design: a file merely touched would otherwise count too;
   - a commit on both sides, different: git decides whether the build is affected.
     `pathsChangedBetween` (`src/launcher/git-head.ts`) checks that both commits exist
     (`git cat-file -e <id>^{commit}`), then runs
     `git diff --quiet --end-of-options <running> <HEAD> -- <WATCHED_PATHS>`. Exit 0 (no watched
     file changed, such as a documentation-only pull) is current. Exit 1 is out of date. Anything
     else is out of date too: a commit this clone does not have (a shallow clone, another fork),
     git failing or timing out, or a running commit that is not a full hex id (it arrives over
     HTTP and never reaches git). Without this, a documentation-only pull, after which
     `npm run app` rightly skips the build, left a notice that no plain restart cleared;
   - a commit missing on either side (a tarball, no git): out of date when a watched source file
     is newer than the build's time;
   - a dev server: never.

   When out of date it prints the reason and the restart line: stop that app (Ctrl-C in its
   terminal), then `npm run app -- --build`, with the install step first when one is due. Then it
   opens the browser and exits 0, as before. It never stops, kills or rebuilds a running app. The
   demo launcher never attaches to a running server, so it does not run the check.
4. **The install check.** Before a build, `readInstallState` (`src/launcher/install-state.ts`)
   compares `package-lock.json` with `node_modules/.package-lock.json`. That is the record npm
   writes of what it installed, measured with npm 11 after `npm ci`. It has the same shape, the
   same version, `resolved`, `integrity` and `link` for every package, no root entry, none of the
   optional packages for another platform, and nothing the lockfile lacks. A package missing
   from the record counts as a difference unless it is `optional: true`. That is the whole rule
   for every platform: in this lockfile, all 132 entries that name an `os`, `cpu` or `libc` are
   `optional`, the 11 `devOptional` entries and the 10 `peer` entries without `optional` name no
   platform and are always installed, and a real-file test keeps every platform-bound entry
   `optional` (measured on macOS; CI runs the same tests on Linux). A difference prints
   `run npm install`. Each `patches/*.patch` is checked by content: every non-blank line it adds
   must be in its file under `node_modules`. On this repository's patch, reversed with
   `npx patch-package --reverse`, 154 added lines were missing, and 4 new files; re-applied, 0. A
   missing patch prints `rm -rf node_modules/<package> && npm install`, because a plain
   `npm install` keeps the old patch. Every name printed from a local file (a lockfile key, a
   patch file's name) is cleaned of control bytes first (`cleanTerminalText`, `probe.ts`). The
   launcher never runs either command, and it refuses
   nothing new: it warns, then builds. If that build fails while `node_modules` was behind, it
   names the install step again.
5. **Rebuild roots.** The launcher's rebuild rule, the source-time test in 3 and the git diff in 3
   read one list, `WATCHED_PATHS` (`src/launcher/build-freshness.ts`), which now also holds
   `patches/`, `.nvmrc` and `node_modules/.package-lock.json`. Measured: a
   no-op `npm install` rewrites both lockfiles, but `npm ci` rewrites only the installed one, so
   without it a build made before an `npm ci` stayed "up to date".
6. **Node.** Below `engines.node` (only a `>=x.y.z` range can be judged), the launcher warns and
   names the version in `.nvmrc`. It never refuses.
7. The README has an "Updating" section with the steps.

**Alternatives considered.**
- *Stamp with Next's `BUILD_ID` or a file in `.next`.* The launcher would read the build on disk,
  not the one the running server loaded. A file written after `next build` is also missing
  whenever someone builds without the script.
- *Next's `env` block in `next.config.ts`.* It is evaluated whenever the config loads, so
  `next start` and every test that imports the config would run git. The webpack hook runs only
  when webpack compiles.
- *Compare only times, with no git.* Every file touched after a build would read as out of date.
  The commit is exact when both sides have one, and times are the fallback.
- *Compare the commits alone.* A commit that changes no built file (documentation) moves HEAD
  without a rebuild, so the notice would stay on a healthy setup until a forced rebuild.
- *Refuse to build while `node_modules` is behind, or run `npm install` from the launcher.*
  Rejected: the launcher refuses nothing new, and installing is the owner's step to take. With the
  installed lockfile among the rebuild roots, the build after their `npm install` follows.
- *Check the patch by comparing file times.* A plain `npm install` after a patch change rewrites
  the lockfile times while leaving the old patch in place, so times would say "fine" in exactly
  the half-patched case.

**Consequences.**
- `src/sync/build-stamp.ts` and `src/launcher/git-head.ts` import nothing relative: Next's config
  loader, which loads them, cannot follow the repository's `.js` specifiers. A new import there
  must be a Node module.
- An app built before this change reports no `build`, so the first `npm run app` after pulling
  it says that app is older than the checkout. That is true.
- The status route now tells any local caller which commit the app runs. It was already open to
  every process on the machine (DECISIONS #68), and the repository is public.
- Updating npm can change the installed lockfile's shape. The real-file test in
  `src/launcher/install-state.test.ts` fails on CI's platforms first.
- Tests: the stamp (`src/sync/build-stamp.test.ts`), git in real temporary repositories
  (`src/launcher/git-head.test.ts`), the lockfile, patch and Node rules on measured fixtures and on
  this repository's own files (`src/launcher/install-state.test.ts`), the messages
  (`src/launcher/update-notice.test.ts`), the attach step on real sockets
  (`src/launcher/running-app.test.ts`, which also runs the real git rule on a checkout in
  miniature: a documentation-only commit, a watched-file commit, an unknown commit, no git), the
  config's definition and the server's reading
  (`web/src/lib/app-build.test.ts`), the route (`route.test.ts`). In real processes,
  `src/ci/launcher-update-notice.test.ts` runs the `npm run app` command line with
  `src/launcher/test-support/app-attach-fixture.ts` against a stand-in app on a free port: the
  notice for another commit and for no stamp, none for this commit or a dev server.
