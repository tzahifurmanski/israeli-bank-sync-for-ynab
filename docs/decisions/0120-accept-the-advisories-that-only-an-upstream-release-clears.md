# 120. Accept the advisories that only an upstream release clears, and record each

- **Status:** Active
- **Date:** 2026-11-27
- **Area:** CI and process
- **Amends:** [#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md)

**Context.** `npm audit` reported 30 entries on 2026-11-27: 12 high, 18 moderate, no critical. The
numbers were quoted in several places (a known-issues line, the security policy, the dev-process
notes) and had drifted: they still named the postcss advisories that Next 16 cleared
([#117](0117-move-to-next-js-16-on-webpack-the-request-guard-becomes-a-proxy.md)). Decision #28
only said "accepted advisories", with no list. A reader could not tell which advisories were
looked at, which were reachable and which were simply never read.

An audit run that day, with nothing yet changed, gave:

- One high chain under vite, the dev dependency of vitest (six advisories on vite 8.2.2, fixed from
  8.2.4 and 8.3.x). This one npm could fix without a major.
- Eleven entries on one chain under `israeli-bank-scrapers` 6.13.0, down to `puppeteer`.
- Eighteen moderate entries, all in jest 30's tree, from two advisories on `glob` and `minimatch`.

`npm audit fix` was dry-run first and then applied with `--before 2026-11-24`, so nothing younger
than three days entered the lockfile. Every changed entry resolves on `registry.npmjs.org` and none
has an install script. The scraper, `puppeteer` and `next` did not move. That cleared the vite
advisories (vite 8.2.2 to 8.3.8, with rolldown, postcss, nanoid, glob 13.0.7, babel-plugin-istanbul
and zod outside chromium-bidi moving inside their ranges). It left 29 entries: 11 high, 18
moderate, eight advisories in all.

A newer vite (8.4.0), rolldown (1.3.4) and postcss (8.5.34) exist, one day old or less on that date.
They were not taken: nothing in them is needed for an advisory.

**Decision.** The eight advisories below are accepted. They are not patched, because no release
inside this repository's reach clears them, and each is judged for whether the vulnerable code runs
in this app. The accepted ids are in [0120-accepted-advisories.json](0120-accepted-advisories.json),
and `src/ci/audit-accepted.test.ts` fails if that list is malformed or if this record leaves one
of its ids out.

| Group | Advisories (severity) | Packages | How it gets in | Reachable in this app? | What clears it |
|---|---|---|---|---|---|
| FTP client in a proxy resolver | GHSA-c475-qrg2-pj4r (high), GHSA-5pm8-86m8-9m6r (moderate), GHSA-r4jh-29pc-gfqr (moderate) | `basic-ftp`, and through it `get-uri`, `pac-proxy-agent`, `proxy-agent` | scraper, puppeteer, `@puppeteer/browsers`, `proxy-agent`, `pac-proxy-agent`, `get-uri`, `basic-ftp` | No, by construction. `proxy-agent` is used by `@puppeteer/browsers` only in its download code (`httpUtil.js`), which fetches a browser archive. `basic-ftp` runs only when the proxy setting is a PAC script address that starts with `ftp:` (`pac+ftp://`), set through the proxy environment variables, and the advisories need the FTP server to be hostile (a crafted listing, or a password with line breaks, which the app never sends). The browser the worker starts gets only `--remote-debugging-pipe` (`WORKER_BROWSER_ARGS`) and no proxy option, and the scraper has no proxy code. The environment variables of a real run are not set by this repository; whether the owner's own shell sets one is not established. | A puppeteer release that moves `proxy-agent` past 8.0.2 and `basic-ftp` past 6.2.3, taken in through an `israeli-bank-scrapers` release that allows it. The scraper allows puppeteer `^24.40.0` only. |
| Zip extraction | GHSA-jmr9-qjv8-65gv (high), GHSA-7pqw-9j4j-h8q3 (high) | `extract-zip` (every version is affected; none is fixed) | scraper, puppeteer, `@puppeteer/browsers`, `extract-zip` | Only when a browser is downloaded: `npx puppeteer browsers install`, run by hand on the owner's machine and not by a sync (`@puppeteer/browsers` `fileUtil.js`). The archive comes from the browser vendor's download host. An attacker would need to serve a zip with symlink entries from that host, or break the TLS connection to it. The running app never extracts anything. | A release of `@puppeteer/browsers` that stops using `extract-zip`. Nothing fixes `extract-zip` itself. |
| Validation library in the WebDriver BiDi path | GHSA-mrhx-c7xc-m3w5 (high) | `zod` below 4.6.6, as the copy `chromium-bidi` carries (it asks for `^3.24.1`) | scraper, puppeteer, `chromium-bidi`, `zod` | Not established as unreachable, but not reached on the default path. `chromium-bidi` is loaded by puppeteer-core's BiDi-over-CDP bridge (`bidi/BidiOverCdp.js`), which runs only when a launch asks for the WebDriver BiDi protocol. The scraper launches Chrome over the default DevTools protocol, and nothing in this repository selects BiDi. To hit the bug, the other side of a BiDi connection would have to send a message with a very large constrained collection, and that side is Chrome itself. The other zod copy in the tree is 4.6.7 and is not affected. | A `chromium-bidi` release that depends on zod 4.6.6 or later, through a puppeteer release the scraper allows. |
| Globbing in the test runner | GHSA-3g3m-2fjr-6pw4 (moderate) | `glob` 13.0.7 and 10.5.0 (the copy under `test-exclude`) | jest 30 (`jest-config`, `jest-runtime`, `@jest/reporters`, `test-exclude`), dev only | No. It is a development dependency; it never reaches the shipped app. The advisory needs a glob call that is given an abort signal and a hostile pattern or tree, and the patterns here are the repository's own test and coverage settings. | A jest release that depends on glob 14.0.2 or later. jest 30.5.2 asks for `^13.0.6`, and glob 13.0.7 is the last 13.x. |
| Pattern matching in the test runner | GHSA-g3hv-75wg-m249 (moderate) | `minimatch` 9.0.9, 10.2.6 | the same jest tree, dev only | No, for the same reason: the patterns are the repository's own settings. The advisory is a slowdown from a crafted pattern. | A jest release whose glob and test-exclude depend on minimatch 11.0.1 or later. |

The 29 entries in `npm audit` are these eight advisories counted once per package that carries
them: 11 high (the scraper, puppeteer, `puppeteer-core`, `@puppeteer/browsers`, `chromium-bidi`,
`proxy-agent`, `pac-proxy-agent`, `get-uri`, `basic-ftp`, `extract-zip`, `zod`) and 18 moderate
(`glob`, `minimatch`, `test-exclude`, `babel-plugin-istanbul`, `babel-jest` and eleven more jest
packages that depend on them).

`npm audit` offers one fix for the puppeteer chain: install `israeli-bank-scrapers` 6.7.1. That is a
downgrade to the version before #97, not a fix: its puppeteer is older and has more advisories, and
the patch no longer applies to it. It is ignored. The same goes for the jest fix ("install jest
29.7.0"), a downgrade of a major.

**Policy.**

- No blocking `npm audit` step in CI, as before ([#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md)). CI cannot act on
  an advisory that only an upstream release clears, and a newly published advisory must not turn
  an unrelated pull request red.
- The count and the table are re-recorded by amending this decision when the list changes. A date
  and a number in a running-text line elsewhere (the status page, the security policy) are not kept:
  they point here.
- The review trigger is every `israeli-bank-scrapers` bump and every Dependabot security pull
  request. On each, run `npx tsx scripts/audit-accepted.ts` by hand. It runs `npm audit --json` and
  prints the accepted advisories still present, the accepted ones that are gone (remove them from
  the list and from the table) and any new high or critical one not accepted (exit code 1). A new
  one gets its own row here, with its reachability read from the advisory and the code, or it
  gets fixed.
- A fix that exists but is under three days old is not taken. It is recorded here as "fix exists
  upstream, too new to adopt on" its date, and taken when it is old enough.

**Alternatives considered.**

- Downgrade the scraper to 6.7.1, as `npm audit fix --force` offers: rejected, it is not a fix and it
  breaks the patch.
- Add an npm `overrides` entry for each package: rejected. For `chromium-bidi` and `zod` it would cross
  a major (3.x to 4.x) under a library that was not tested with it, and #28 measured that
  `overrides` does not reach a workspace package's dependency in this repository.
- A blocking audit step in CI, or an allow-list of ids that CI checks against the live audit:
  rejected. The first fails on advisories nobody here can fix; the second fails the day an advisory
  is published. The check the repository does run offline is that the list is well formed and that
  this record names every id on it.
- Keep the ids in a fenced block in this record, which the test parses: rejected. A separate JSON
  file is read as is by the test and by the script, with no Markdown parsing between them.
- Take vite 8.4.0, rolldown 1.3.4 and postcss 8.5.34: rejected, under three days old, and no
  advisory needs them.

**Consequences.** The list of what is accepted, and why each item is safe or not established, is
in one place. The reasoning for the puppeteer chain depends on how the browser is launched: if the
worker ever passes a proxy option, selects the BiDi protocol, or downloads a browser during a sync,
the matching rows above must be re-read first. They clear when an `israeli-bank-scrapers` release
moves puppeteer, and a scraper bump still needs the owner's one-account canary
([#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md)).
