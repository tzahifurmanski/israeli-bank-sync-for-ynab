# 144. The README opens on a scripted recording; one version is stated everywhere

- **Status:** Amended by [#145](0145-a-plain-npm-install-downloads-no-chrome-a-missing-one-is-explained.md)
- **Date:** 2026-11-29
- **Area:** Documentation
- **Since then:** The README no longer says `npm install` downloads Chrome or offers the `PUPPETEER_SKIP_DOWNLOAD=1` tip, and its install times were measured again: a project file now makes a plain install download no browser ([#145](0145-a-plain-npm-install-downloads-no-chrome-a-missing-one-is-explained.md)).

**Context.** Two loose ends before the repository is published.

The README's first screen is what a visitor judges the project by, and it showed one still
screenshot. Four stills (made by `scripts/demo-screenshots.ts` from `npm run demo`) show the
screens but not the loop that is the point of the app: sync, review with suggestions, a person
approving, import, a calm dashboard. Whatever showed that loop had to be reproducible from the
repository, show only invented data, and render inline on GitHub. On the machine that made it,
neither `ffmpeg` nor `gifski` was installed, Puppeteer's shared Chrome was broken, and
Playwright's pinned Chromium was not installed.

The changelog's topmost heading said `1.0.0 - Unreleased`, while the root manifest, the four
workspace manifests, their entries in `package-lock.json`, the version each MCP server reports
in its MCP handshake (a literal in its `index.ts`) and `docs/openapi.yaml`'s `info.version` all
said `0.1.0`. Nothing tied these together, so a stranger running `npm ls`, an MCP client
listing the servers and a reader of the changelog saw different versions of one project.

**Decision.**

- **A recording under the title, made by a script.** `scripts/demo-recording.ts` drives a fresh
  running demo, like the screenshot script, and writes `docs/images/demo.gif`: the dashboard,
  Sync all filmed every 700 ms and each sample shown for 80 ms (about eight times faster than
  real time), the review screen arriving with its suggestions, a category picked for a row that
  needs one and the row approved (its category then fills the same shop's other row), "Approve
  high-confidence", the import dialog, the import, and the calm dashboard. The rest of the review
  (a split, an ignore, the last approvals) is done off camera, between two frames, so the import
  reads 19 rows as in the end-to-end walk. A cursor is drawn into the page by an init script,
  because headless screenshots have none. Each filmed page is checked for the "Demo data"
  banner, and the script refuses a server that is not a demo. It imports, to the demo's stand-in
  YNAB, so a demo serves one recording.
- **GIF, through `sharp`, with no new dependency.** GitHub renders a repository GIF inline
  everywhere; a video file in the repository is not played inline. `sharp` is already installed
  (Next.js brings it, and the screenshot script uses it), and its libvips carries `cgif` and
  `libimagequant`: the frames are joined with one shared 256-colour palette and no dithering,
  which keeps the app's flat colours flat. The committed take is 1280x800, 75 frames after
  duplicate frames are merged, 13.7 s, 0.58 MB.
- **The recording showed a product bug, fixed rather than cut.** Its first frame, a demo that has
  never synced, read "Everything's in sync. Nicely done." beside tiles saying 5 accounts need
  syncing and 0 are up to date: the dashboard headline looked only at the review count. The
  headline now reads the same counts as the tiles (`needSync` in `dashboard.tsx` is the array
  the "accounts need syncing" tile counts): the review count first, then "N accounts need
  syncing.", and "Everything's in sync" only when no account needs syncing and nothing waits.
  The recording was made again after the fix.
- **The browser is a choice, never a download.** Both capture scripts share
  `scripts/demo-browser.ts`: Playwright's pinned Chromium by default, or the executable
  `DEMO_SCREENSHOTS_CHROMIUM` names (the recording was made with Google Chrome 158 on macOS).
  Playwright's own throwaway profile is used and removed on close; no one's real profile is.
- **A guard holds the README to it**, in `src/ci/readme-assets.test.ts`: the recording is shown
  before the README's first `##` heading, with alt text of at least 40 characters, and is a
  well-formed GIF (the guard walks its blocks) of more than one frame, with the looping
  extension, at most 1400 px wide and at most 5 MB, a cap of its own beside the screenshots'
  400 KB. It was seen to go red with the file removed, with 6 MB appended to it, and with its
  alt text cut to one word.
- **The quick start states measured times, and says what it measured.** The README's first
  screen is the title, the badges, the tagline, the recording, five lines on what the app does
  and does not do, and "Try it in two commands"; the demo's details, its network guard and the
  four stills move to a "The demo" section further down. The times come from a fresh clone of
  the branch, on an Apple M4 Max on a fast connection: `PUPPETEER_SKIP_DOWNLOAD=1 npm install`
  took 4.7 s with a warm npm cache and 6.3 s with an empty one (772 packages, 167 MB fetched),
  the first `npm run demo` was ready after 12.3 s, 11.4 s of it the one-time web build, and a
  second start after 0.8 s. The README gives these numbers with the machine, and says a slower
  machine or connection takes longer. A plain `npm install` in that clone ran Puppeteer's
  postinstall, which tries to download Puppeteer's Chrome: npm's allow-scripts notice about it
  is a warning unless `strict-allow-scripts` is on, which it is not by default. Three documents
  had said the notice held the script; the README and the two living ones now say it runs, and
  how to skip it.
- **One version, and the changelog is its source.** Every place above says `1.0.0`, the version
  of the changelog's topmost `## [x.y.z]` heading. A release is cut in the changelog (its
  heading gets the date), and the manifests follow it. The heading keeps "Unreleased" until the
  cut-over sets the date. The lock file was refreshed with `npm install --package-lock-only`;
  its diff is the six version fields and nothing else.
- **The servers keep a literal.** Each MCP server still writes its version as a literal in its
  `Server` call, rather than reading its `package.json` at start: reading a manifest at run time
  adds a file read and a path that differs between `src/` and `dist/`, to save one line per
  release that the guard below already catches.
- **A guard holds them equal**, `src/ci/release-version.test.ts`: the root manifest, every
  workspace manifest, the lock file's top-level version and its entry for the root and each
  workspace, each server's reported version and the OpenAPI `info.version` must equal the
  changelog's topmost version. A `## [Unreleased]` heading with no version is passed over, so
  the rule holds in either Keep a Changelog style. It was seen to go red with the review
  server's literal changed to `1.0.1` and with the OpenAPI version changed to `0.9.0`.

**Alternatives considered.**

- *`ffmpeg` or `gifski`.* Better encoders, but a system tool every contributor who regenerates
  the recording would have to install, and neither was on the machine.
- *A pure-JavaScript GIF encoder as a devDependency.* Not needed while `sharp` is installed, and
  its quantiser would be a second one to tune.
- *Playwright's video recording.* It writes WebM through an `ffmpeg` build Playwright downloads,
  and GitHub does not play a repository video inline.
- *APNG or animated WebP.* Smaller for some content, but less certain to render everywhere a
  README is shown.
- *Recording the whole review on camera.* Twenty rows of approvals would take most of the time
  budget; two hand approvals and one bulk approval show the same rule.
- *Regenerating the four screenshots too.* Not done: captured again on the same day, they
  differ from the committed ones only in the dates, which follow the day the demo runs, and in
  the phase of a decorative background gradient.
- *Leave the manifests at `0.1.0` until the release.* Rejected: the first public commit would
  carry two versions, and nothing would say which one is meant.
- *Read each server's version from its `package.json`.* Rejected for the reason above.
- *Make the manifests the source and check the changelog against them.* Equivalent for the
  check; the changelog was chosen because it is where a person decides a release.

**Consequences.**

- A change to a screen the walk passes through, or to the demo data, makes the recording due
  again, as it does the screenshots: start a fresh demo, run the script, look at the GIF and
  its frames. `docs/reference/setup-and-integrations.md` has the steps.
- The walk is keyed on the screens' words and on demo rows (the toy shop, the split, the
  employer's refund). A rename there breaks the script, not a test; the end-to-end demo walk,
  which uses the same rows, fails first.
- A release bumps every place at once, or the version guard fails and lists each place that
  lags. A new workspace or a new MCP server is covered by itself: the guard reads the root
  manifest's `workspaces` and every `mcp-servers/*/src/index.ts`.
