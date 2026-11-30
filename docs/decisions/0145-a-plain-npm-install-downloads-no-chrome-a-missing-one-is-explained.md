# 145. A plain npm install downloads no Chrome; a missing one is explained

- **Status:** Active
- **Date:** 2026-11-29
- **Area:** Documentation
- **Amends:** [#144](0144-the-readme-opens-on-a-scripted-recording-one-version-is-stated-everywhere.md)

**Context.** A stranger's `git clone … && npm install && npm run demo` ran Puppeteer's
postinstall, which downloaded about 150 MB of Chrome that the demo never uses. npm's notice that
the script is "not yet covered by allowScripts" is only a warning while `strict-allow-scripts` is
off, which is its default. Decision 144 documented the download and a `PUPPETEER_SKIP_DOWNLOAD=1`
tip; the better answer is that the first command downloads nothing, and a user who wants real bank
syncs installs Chrome with one documented command.

**Decision.**

- **A project file Puppeteer reads itself.** The repository root holds `.puppeteerrc.cjs` with
  `skipDownload: true`. Puppeteer's postinstall (`node install.mjs`) calls `getConfiguration()`,
  which runs a cosmiconfig search with the `global` strategy from `process.cwd()` upward. npm runs
  the script in the package's own directory (`node_modules/puppeteer`, hoisted to the root's
  `node_modules`), so the search walks up to the project root and finds the file, with
  `israeli-bank-scrapers` pulling Puppeteer in as a transitive dependency of a workspace. Measured
  in a fresh clone with an empty `PUPPETEER_CACHE_DIR` and nothing else set: `npm install`
  (npm 11.17, empty npm cache) took 7.0 s, the Puppeteer cache stayed empty, and `npm rebuild
  puppeteer` printed no download; the patch test passed, and `npm run demo` was ready after 15 s,
  stopping cleanly on SIGTERM.
- **It changes install only.** `skipDownload` is read by the installer and by the CLI's
  no-argument form. Launch resolves its executable from the cache directory and the pinned build
  id, neither of which the file sets, so the worker finds Chrome where it did.
- **One command to install it.** `npx puppeteer browsers install chrome`. Naming the browser
  takes the CLI's single-install path, which ignores `skipDownload` and installs the build
  Puppeteer pins (`PUPPETEER_REVISIONS`, the same value `launch` looks for). The no-argument form
  would skip it, so the docs always name the browser. The README, CLAUDE.md, CONTRIBUTING.md and
  the patch upgrade steps carry it, with the existing check that it launches.
- **A missing Chrome is a `config` error naming the command.** Puppeteer's launcher throws
  `Could not find Chrome (ver. …)` before anything starts, with a cache path and two paragraphs.
  `classifyScraperError` now matches that anchored start as `config` (setup on this machine, not a
  bank's answer) and `describeScraperError` shows `CHROME_NOT_INSTALLED_MESSAGE` instead. The
  test provokes the real launcher error from an empty cache, so a reworded upstream message turns
  it red.
- **A guard.** `src/ci/puppeteer-install.test.ts` holds the config file, its `skipDownload: true`
  and the README's command in place.

**Alternatives considered.**

- **npm's `allow-scripts` in the root `package.json`.** The installed npm (11.17) has it, but the
  repository declares Node 22, whose npm ignores the setting, and with `strict-allow-scripts` off
  a package not listed still runs. A mechanism that depends on the user's npm version is weaker
  than one Puppeteer reads itself, so it is not used.
- **`PUPPETEER_SKIP_DOWNLOAD` in an `.npmrc`.** npm hands `.npmrc` keys to a script only as
  `npm_config_*` variables, and Puppeteer 24 reads that prefix only for its log level and proxy
  settings (checked in its installer), not for the skip switch.
- **Keeping the README tip.** It put the burden on the stranger and was wrong by default.

**Consequences.**

- A first real sync on a fresh checkout stops at once with the install command in its message,
  until Chrome is installed. An upgrade that moves Puppeteer's pin needs the same command again.
- `.puppeteerrc.cjs` is found from any directory under the project root, so a developer's own
  Puppeteer scripts run there also skip downloads. They get their browser with the same command.
- `ci.yml` still sets `PUPPETEER_SKIP_DOWNLOAD`. It is now redundant for the install, and is
  left as a second layer.
- Decision 144's README sentence about the download and its tip are replaced; its measured times
  are replaced by new ones from a plain install.
