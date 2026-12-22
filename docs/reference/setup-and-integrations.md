# Setup and integrations — reference

How the app is set up and how it talks to the outside world: the repository layout, the patched
scraper library, each bank's limits, the two MCP servers and the YNAB client, configuration and environment
variables, provider rules, credentials, the OneZero certificate and demo mode. The rules
themselves, one line each, are in [AGENTS.md](../../AGENTS.md); this file holds the detail and the
reasons behind them. Read the matching section before changing that area.

## Contents

- [Overview](#overview)
- [Repository layout](#repository-layout)
- [The scraper library and its patch](#the-scraper-library-and-its-patch)
- [Banks and their limits](#banks-and-their-limits)
- [MCP servers](#mcp-servers)
- [Configuration](#configuration)
- [Environment variables](#environment-variables)
- [Account mapping](#account-mapping)
- [Provider rules](#provider-rules)
- [Credentials](#credentials)
- [Launcher and doctor](#launcher-and-doctor)
- [OneZero client certificate](#onezero-client-certificate)
- [1Password item names](#1password-item-names)
- [No personal data](#no-personal-data)
- [Workflow](#workflow)
- [Finding account ids](#finding-account-ids)
- [Demo mode](#demo-mode)

## Overview

The project syncs transactions from Israeli banks and credit card companies to YNAB (You Need A
Budget). The product is the standalone web app: `npm run app` → Dashboard → Sync → Review →
Import, with a single 1Password prompt at boot.

There is no AI in the money path. Matching and categorisation are deterministic (YNAB history,
learned aliases and config-driven rules), and a person approves every row.

Two MCP (Model Context Protocol) servers are an optional integration for interactive use: an
AI agent can read bank data, or propose on review rows and read balance checks through them, but
only when the user runs them. For the budget itself an agent uses YNAB's own MCP server
(DECISIONS #156).

See also [ARCHITECTURE.md](../ARCHITECTURE.md) for the system design and data flow,
[DECISIONS.md](../DECISIONS.md) for the decisions and their reasons,
[STATUS.md](../STATUS.md) for what works today, and
[israeli-bank-scrapers-enddate.md](../patches/israeli-bank-scrapers-enddate.md) for the library
patch in depth.

## Repository layout

| Path | What it holds |
|---|---|
| `mcp-servers/israeli-banks/` | MCP server that fetches from the banks |
| `mcp-servers/review/` | MCP server that proposes on the running app's review rows (DECISIONS #131) |
| `src/sync/` | The sync and matching logic: mostly pure modules, most with a sibling `.test.ts`; shared test builders in `src/sync/test-support/` (import them as `@sync/test-support` from web) |
| `src/credentials/` | The 1Password note I/O and the one-time migration |
| `src/ynab/` | The YNAB API client and its types, used by the app (`@ynab-client`), the worker, the demo and the scripts |
| `src/launcher/` | The pure decisions behind `scripts/app.ts` (DECISIONS #140) and `scripts/doctor.ts` (DECISIONS #149) |
| `src/demo/` | Demo mode's invented data and stand-ins (DECISIONS #129) |
| `src/ci/` | Guard tests: workflows, docs, security rules, licences and the like |
| `scripts/` | The app launcher, the demo launcher, the sync worker, fallback CLIs and probes |
| `web/` | The web app (Next.js 16) |
| `config/` | Committed `*.example.json` templates and `*.schema.json` schemas; the live files are gitignored |
| `data/` | Sessions, the ledger, timing reports and logs (gitignored) |
| `docs/` | Documentation |

[module-map.md](module-map.md) lists every source module and script, one line each. A few points
the layout alone does not say:

- `src/credentials/op-exec.ts` is the ONE `op` process runner: argv only, and `opFailure` rethrows
  with the message only, never `cause`, because an exec error may carry `op`'s output.
  `op-read.ts` (`readOpField`) does validated field reads for the CLIs, and `op-item-field.ts`
  (`setOpItemField`) writes one field, with the value on stdin only.
- `scripts/sync-cli.ts` is the spawned sync worker, a thin shell over
  `src/sync/sync-cli-core.ts` (ports, `parseJobSpec`, `runSyncJob`). It is the only session
  creator and the only place `ScraperClient` and Puppeteer run.
- `scripts/app.ts` (`npm run app`) and `scripts/doctor.ts` (`npm run doctor`) are thin shells over
  `src/launcher/`. `scripts/migrate-credentials-to-note.ts` (`npm run setup:credentials`) is a thin
  shell over `src/credentials/migrate-cli.ts`.
- `scripts/fetch-hapoalim.ts` (Hapoalim with browser 2FA) and `scripts/onezero-get-token.ts`
  (OneZero OTP bootstrap) are fallbacks; the app does both itself.
- `scripts/probe-payee-map.ts` is a strictly read-only live probe of the payee-to-category map
  ([dev-process.md](dev-process.md#commands)).

## The scraper library and its patch

### Pin and install

`israeli-bank-scrapers` is pinned EXACTLY (`"israeli-bank-scrapers": "6.13.3"`, no caret, in
`mcp-servers/israeli-banks/package.json` and in its `package-lock.json` workspace entry;
DECISIONS #97, #159). A patch file is written against one
version's compiled output, so a silent `npm update` drift would break it.

`patch-package` applies `patches/israeli-bank-scrapers+6.13.3.patch` on `npm install`.

- ⚠️ After a patch FILE changes, `npm install` alone can leave `node_modules` half-patched:
  patch-package cannot apply a new patch over the old one already applied. Reinstall the
  package: `rm -rf node_modules/israeli-bank-scrapers && npm install`.
- To upgrade: retest the patch, regenerate it if needed with
  `npx patch-package israeli-bank-scrapers`, and prove `patches.test.ts` goes red with
  `npx patch-package --reverse`.
- [UPSTREAM.md](../patches/UPSTREAM.md) tracks each hunk's upstream status, and
  [israeli-bank-scrapers-enddate.md](../patches/israeli-bank-scrapers-enddate.md) has the full
  technical detail.

### Chrome for a real sync

npm's allow-scripts only warns about Puppeteer's postinstall by default (`strict-allow-scripts`
is off), so `npm install` runs it. The root `.puppeteerrc.cjs` (`skipDownload: true`, found by
Puppeteer's cosmiconfig search from the package directory up to the project root; DECISIONS #145)
makes that run download nothing.

So a real sync needs one `npx puppeteer browsers install chrome` first. It installs the pinned
build (148.0.7778.97 for puppeteer 24.43.1) even with that setting. Then check that it launches:
`npm run doctor` launches and closes it headless, the worker's way (DECISIONS #149). A sync that
finds no Chrome stops with a `config` error naming the install command.

### The ten hunks

| Hunk | File | What it does |
|---|---|---|
| 1–2 | `lib/helpers/dates.js`, `lib/scrapers/base-isracard-amex.js` | Honour `endDate` |
| 3 | `lib/scrapers/hapoalim.js` | Wait 120 s for the post-login redirect |
| 4 | OneZero fetch and login | mTLS client certificate, Android TLS fingerprint, User-Agent, `idToken` login |
| 5 | `lib/scrapers/visa-cal.js` | Detect a wrong password |
| 6 | `lib/scrapers/base-scraper-with-browser.js` | Wait out a Cloudflare bot challenge |
| 7 | `lib/scrapers/base-isracard-amex.js` | Skip the Isracard/Amex card-balance page |
| 8 | `lib/scrapers/base-isracard-amex.js` | Keep each card's bills (`bills` on the account) |
| 9 | `lib/scrapers/visa-cal.js` | Keep the card-level bill (`bills` on the account) |
| 10 | `lib/scrapers/base-isracard-amex.js` | Say what a refused first sign-in step answered |

**Hunks 1–2: `endDate`.** Without them the library always fetches from `startDate` through
**today + 1 month**, which wastes calls and raises the 429 risk.

**Hunk 3: Hapoalim redirect.** It extends the post-login `waitForRedirect` to **120 s**, which
gives the in-app Hapoalim 2FA flow time to finish.

**Hunk 4: OneZero.** Ported from upstream PRs #1172 and #1209 (DECISIONS #46, #87, #94). Cloudflare
in front of `identity.tfd-bank.com` and `mobile.tfd-bank.com` answers with a `403 text/html` page
(upstream issue #1144) any client that does not present the OneZero Android app's client
certificate, a ClientHello that fingerprints as Android's Conscrypt stack (JA4
`t13d1513h1_8daaf6152771_eca864cca44a`; Node's default is `t13d5211…`), and the app's
User-Agent. The hunk:

- adds `lib/scrapers/one-zero-client-cert.js`, with `loadOneZeroClientCert()` and
  `ONE_ZERO_USER_AGENT`. It carries no certificate or key: the loader reads them from the user's
  local PEM file at the first OneZero request (DECISIONS #119; see
  [OneZero client certificate](#onezero-client-certificate));
- adds `lib/helpers/android-tls.js`, exporting `ANDROID_CONSCRYPT_TLS_OPTIONS` (our own module;
  #1209 keeps the options private to `helpers/fetch`);
- makes `fetchPost` and `fetchGraphql` accept a `clientCert`, sent through `https.request` (without
  one, the library's `fetchPost` uses Node's own `fetch`, as it has since 6.13.0), in `fetchPostWithMtls` with the TLS options
  and a 30 s inactivity timeout;
- sends the certificate and the User-Agent on all 7 OneZero calls, and uses `IDENTITY_SERVER_URL`
  without its trailing slash;
- makes a non-JSON body throw `status code N and a non-JSON body` instead of a JSON parse error;
- carries #1209's login: a JWT whose payload says `tokenType: 'idToken'`, passed as
  `otpLongTermToken`, skips `/getIdToken` and goes straight to `/sessions/token`, and a login
  returns the `idToken` as `persistentOtpToken`;
- adds `mapIdentityError`, which turns an identity refusal into a login result instead of a
  TypeError: a refused saved JWT → `TWO_FACTOR_RETRIEVER_MISSING` ("…expired or was revoked…"),
  account locks → `ACCOUNT_BLOCKED`, a forced change → `CHANGE_PASSWORD`, anything else →
  `INVALID_PASSWORD` carrying the bare type.

`ScraperClient` maps `TWO_FACTOR_RETRIEVER_MISSING` to `twoFactorRetrieverMissing`, which
`classifyScraperError` reads as `tokenExpired` by type. A bare `ErrorInvalidToken` or
`ErrorIdTokenRevoke` (a refused opaque token) matches by text.

`mcp-servers/israeli-banks/src/patches.test.ts` pins the hunk, and
`src/sync/onezero-tls-fingerprint.test.ts` captures the real ClientHello of both senders on a
loopback socket and pins the JA4. **Drop this hunk when upgrading to a release that contains
#1209.**

The in-app token refresh (`src/sync/onezero-otp.ts`) needs the certificate too. Its default
`fetchImpl` is `src/sync/onezero-mtls-fetch.ts`: `node:https` with the certificate from the same
loader, and the User-Agent and TLS options IMPORTED from the patched library's
`one-zero-client-cert.js` and `android-tls.js`, never copied. Dropping the hunk means dropping
those imports (DECISIONS #87).

**Hunk 5: Visa Cal wrong password.** With a wrong password Cal returns 400 and moves the login
iframe to `connect.cal-online.co.il/error;…;error=<message>`, and the page never navigates.
Unpatched, `postAction` then rethrows Puppeteer's `Navigation timeout of 30000 ms exceeded`, so
the account would show a raw timeout. The hunk reads the invalid-password message off that frame
URL and lets `possibleResults` report `INVALID_PASSWORD`. It reaches `/sync` as "Sign-in failed —
wrong username or password", naming the credentials-note entry. Upstream has the same code, so
keep this hunk on upgrade unless it is fixed there.

**Hunk 6: Cloudflare challenge.** `navigateTo` waits out a Cloudflare bot challenge
(DECISIONS #79). A response whose `cf-mitigated` header is `challenge` (a 403 "Just a moment…"
page) is not a failure: `waitForCloudflareChallenge` waits for the reload(s) Cloudflare performs
once the check clears, until the scraper's `timeout` (120 s when unset), and then the usual status
check runs on the last response. A challenge that never clears throws the original text plus
`(Cloudflare challenge not completed within Nms)`. Isracard's login page needs it (upstream
#1181). The behavioural tests in `patches.test.ts` drive a fake page.

**Hunk 7: no card-balance page.** Upstream `fetchAllTransactions` (since 6.10.0, upstream #1154)
opens `/personalarea/cardlist/?WebPage=true` after every fetch, with a bare `page.goto` (outside
hunk 6's wait) and a `waitForFunction` that can wait 30 s. The hunk replaces that call with an
empty `Map`, so Isracard and Amex accounts carry no `balance`. The app never reads card balances,
and each request feeds the bot score (DECISIONS #97). `patches.test.ts` runs the real `fetchData`
on a fake page to prove it never navigates there.

**Hunk 10: the first sign-in step.** Isracard and Amex sign in with two in-page requests:
`ValidateIdData` (ID and card digits), then `performLogonI` (the password). When the first answer
is not the expected one, the library threw a bare "unknown error during login" and dropped it. The
hunk adds the answer's shape or its numeric `Header.Status`, never the bank's text, and
`describeScraperError` puts it at the end of a readable message (DECISIONS #167). The type stays
`unknown`, so the sync screen still offers Retry.

**The library's own block message.** The in-page fetch (since 6.13.0) throws
`Automation detected and blocked by server. Status: N, …` on a 429 or a "block automation" body.
`classifyScraperError` reads it as `blocked`, and `describeScraperError` replaces its proxy
advice with the wait advice.

## Banks and their limits

Tests never contact a bank, and CI cannot. Never probe a bank's login page repeatedly from the
development machine: every request feeds the bot score the worker is judged by.

### Hapoalim

- Bank Hapoalim sends an SMS for 2FA on the first sign-in from a new device; later runs need no
  2FA. The library's `otpCodeRetriever` callback works only for OneZero (API-based 2FA), not for
  Hapoalim (browser-based).
- The app handles it in-app: the spawned sync worker opens a visible Chromium for Hapoalim
  ([web-gui.md](web-gui.md) has the sync pipeline). The first in-app run is the device
  registration.
- On the MCP and fallback-script path, set `ISRAELI_BANKS_SHOW_BROWSER=true` and enter the code
  by hand.

### OneZero

OneZero uses an API-based OTP and a long-term token.

- SMS may be blocked by Twilio, so use the `CALL_OTP` channel. `EMAIL_OTP` tokens do NOT work for
  `getIdToken`.
- **The stored token is the long-lived `idToken`** (DECISIONS #94, which supersedes #66). The OTP
  token `/otp/verify` returns is good for ONE login: the same token a few seconds later gets
  `ErrorInvalidToken`. But `/getIdToken` answers it with an `idToken` JWT that the real app keeps
  and reuses with `/sessions/token` (upstream PRs #1177 and #1209).
- The verify route calls `getOneZeroIdToken` right after `/otp/verify` (with the bundle's email
  and password, the same body as the library's login), saves the `idToken` in
  `otpLongTermToken` through `updateBankField`, and answers `reusable: true`. Patch hunk 4's
  login sees the JWT's `tokenType` and goes straight to `/sessions/token`. So **a OneZero sync
  needs no phone call** until OneZero revokes or expires the token, which reads `tokenExpired`
  ("Refresh token").
- The OTP token is itself a JWT (`tokenType: 'otpToken'`, valid under a day); the `idToken` is
  valid 3650 days. The check must be the `tokenType`, never "is it a JWT".
- If the exchange fails, or the item has no email or password, the route saves the OTP token
  instead (`reusable: false`; the dialog says it is good for one sync).
  `scripts/onezero-get-token.ts` does the same for the per-item entry.

**One phone sign-in per account** (DECISIONS #100). ⚠️ A full sign-in on the OneZero phone app
revokes the saved `idToken` (`/sessions/token` answers 401 `ErrorIdTokenRevoke`), and the app's
own refresh signs the phone app out. This is OneZero's rule, not a code bug. The refusal reads
"OneZero signed this app out…" (`describeScraperError`, keyed on `twoFactorRetrieverMissing`),
and the refresh dialog warns that the call signs the phone app out. Never refresh automatically:
each refresh is a phone call.

**Refreshing in the app.** A sync failing with `tokenExpired` shows a "Refresh token" button on
`/sync`. It places a `CALL_OTP` phone call, takes the code in the dialog and saves the new token
to the token item, `<item>-tokens`, never to the credentials note (DECISIONS #162; the
identity-API flow is `src/sync/onezero-otp.ts`). Once the job has
finished, the dialog's **Sync again** re-runs ONLY the token-expired account(s) and folds the new
job's snapshots into their rows (`SyncProgress`'s `rerun` state), so the other accounts keep
their results and are not signed in to again.

**The CLI fallback.** `scripts/onezero-get-token.ts` is a thin wrapper over the same module. It
saves the token into the `OneZero` item's `otpLongTermToken` field itself, through
`op item get --format json` → patch → `op item edit --template /dev/stdin`
(`src/credentials/op-item-field.ts`): the value is only ever on stdin, never printed and never on
argv.

**A stale or invalid token.** OneZero answers `{"errorResponse":{"type":"ErrorInvalidToken"}}`
with no `resultData`, which the library surfaces on current Node as
`Cannot read properties of undefined (reading 'idToken')`. `ONEZERO_TOKEN_FAILURE` matches the
quoted `'idToken'` or `'accessToken'` (both V8 wordings quote it; older V8's also says
`resultData`) → `tokenExpired`. The quotes keep a transport error's `…/getIdToken` URL from
matching.

**A bot wall is not a token problem.** A web page where JSON was expected classifies as
`blocked`, never `tokenExpired` (`NON_JSON_RESPONSE` and `nonJsonResponseMessage` in
`src/sync/sync-events.ts`). `fetchWindowVia` replaces the raw "Unexpected token '<'" text with a
readable, provider-named message, and `/sync` shows a "Blocked or rate-limited" chip with that
message in its tooltip. The app's own certificate setup error is matched before every other rule
of `classifyScraperError`, as `config`, because its message carries the user's path.

**One window, and token freshness.**

- `maxMonthsForProvider('oneZero')` is 12, so any 1–12-month lookback is ONE window, one login
  (the pinned exception in `provider-registry-agreement.test.ts`). With an `idToken` this is no
  longer required, only fewer logins.
- `web/src/lib/onezero-token-freshness.ts` (on `globalThis`, in memory) tracks the stored token.
  An `idToken` is `reusable`: every sync, from boot, spends nothing.
- A legacy single-use OTP token is tracked: the verify route marks it unused and `startSyncJob`
  spends it. It is given back only when the worker never ran, wrote nothing to stdout, or wrote
  nothing but `job-error` lines (which come before any login); any other stdout keeps it spent
  (DECISIONS #76, #122). One loaded at boot is presumed used.
- A OneZero account whose token is used never reaches the worker: it is folded to `tokenExpired`
  with `ONEZERO_NEEDS_CODE_MESSAGE` (the "OneZero needs a new code" chip) while the other
  accounts sync.

**Diagnosing a OneZero failure.**

1. `data/sync-timings/*.json`: each account's outcome and duration. A fetch that fails in well
   under a second is a refused login.
2. `GET /api/sync/status?job=<id>` on the running app: the error text.
3. `npx tsx scripts/probe-onezero-login.ts --run`: the error code, with no phone call. It prints
   only the status, `errorResponse.type` and KEY names (`describeOneZeroResponse`), and a
   successful `--run` spends a single-use token.

`--otp` on the probe measures the reuse with one phone call: `/getIdToken` once, then two
`/sessions/token` mints from one `idToken`, with nothing saved.

### Isracard and Amex

- **The "Block Automation" 429.** Isracard answers "Block Automation" (HTTP 429) after too many
  requests or failed sign-ins. The block is per IP and lasts **days**, not hours; waiting is the
  only fix.
- **A refused login page.** The block can also refuse the login PAGE: the library's `navigateTo`
  throws `Failed to navigate to url https://digital.isracard.co.il/personalarea/Login, status code: 403`.
  `classifyScraperError` treats a navigation 403 or 429 as `blocked` (`PAGE_REFUSED` in
  `src/sync/sync-events.ts`), and `describeScraperError` turns it into a plain sentence: not a
  password problem; wait, then sync one Isracard account at a time with a short lookback. A
  navigation 404 or 5xx keeps the raw text.
- **The Cloudflare challenge.** The usual cause of that 403 is a Cloudflare bot challenge, not the
  sign-in count: the first response is a 403 with `cf-mitigated: challenge`, and Cloudflare
  reloads the page once the check clears. The check can be the interactive "verify you are human"
  box (upstream eshaham/israeli-bank-scrapers #1181; the mask-only upstream PRs #1199 and #1186
  did not pass here). A headless Chromium never cleared it, and the challenge is a per-request
  score: the same configuration got 200 and a challenge in consecutive runs.
- So patch hunk 6 waits for the reload, and `isracard` and `amex` are `INTERACTIVE_PROVIDERS`:
  a visible window, a 10-minute timeout, first in the job order, and a banner naming the
  provider (DECISIONS #79). A challenge that runs out of time reads "The bank's bot check
  (Cloudflare) was not completed in time…".
- **Window size.** Isracard refuses a request spanning more than 6 months of data. The app's
  windows are 3 months for the Isracard family (`maxMonthsForProvider`; `ISRACARD_FAMILY` lives
  in `sync-windows.ts`, shared with the window cap), because each window is a sign-in.

### Visa Cal

- **A wrong password.** A ~30 s sign-in ending "wrong username or password" is Cal rejecting it;
  patch hunk 5 reads the reason.
- **A correct password rejected** (DECISIONS #96). Cal can reject a correct saved password with
  the same 30 s sign-in step. The worker repeats a rejected Cal sign-in ONCE, after the same-bank
  pause, only when that login's last recorded attempt succeeded (`shouldRetrySignIn`; the history
  comes from `data/sync-timings` through `loadLoginOutcomes`). Never widen the retry to Isracard
  or Amex (bot score), Hapoalim (SMS) or a login with no good last attempt (lockout).
- **The login check.** `mcp-servers/israeli-banks/src/login-check.ts` watches Cal's login POST
  (`…/calconnect/authentication/login`) through the library's `preparePage` hook and records on
  the `fetch` span only `loginSubmitted`, `loginMatchesSaved` (a yes/no comparison with the saved
  values) and `loginStatus`, never a value. On a rejection, `loginMatchesSaved: false` means the
  browser sent different text, and `true` means Cal refused correct details.
- **"… in session storage"** (for example "get init data in session storage") means Cal ACCEPTED
  the sign-in but its dashboard never loaded: Cal's side, not the password. `isCalDashboardNotLoaded`
  gives it a readable message and the same one guarded retry (DECISIONS #106). It is keyed on the
  library's wording: `src/sync/sync-events.test.ts` reads the installed `visa-cal.js` and goes red
  on a reword, so update the rule with the library. Never widen the retry to other Cal timeouts:
  a sign-in timeout can be a wrong password.

### Pauses between sign-ins

- `SYNC_STAGGER_MS` (default 45000) is the pause before another sign-in to the same bank.
- **Every bank syncs at once** (DECISIONS #102): the worker gives each bank a lane, and only that
  lane waits out its pause while the others sync. Within a lane, every sign-in after the first
  waits. Setup's YNAB reads also start together.
- **Isracard and Amex are ONE bank** (one platform, one login page, one bot score), so an Amex
  login waits for an Isracard one and pauses first. Two sign-ins to them at once is what the
  pause exists to prevent.
- **The same pause runs between the fetch windows of ONE account** (`betweenWindows`,
  `run-account-sync.ts` ← `sync-cli-core.ts`, cancel-aware), because each window is its own
  sign-in: a 12-month lookback is 4 Isracard windows.
- **Accounts on one login share its sign-ins** (DECISIONS #99). The cards of one 1Password item
  are one login: the first card signs in for each window, and every later card picks its own card
  from that result, with no sign-in and no pause. Two Isracard items mean two Isracard logins and
  one pause between them.
- Before a lane's pause the worker emits `waiting` for the next account, and `/sync` never counts
  a waiting account as active (DECISIONS #103).

## MCP servers

### Israeli banks server

- Fetches transactions from Israeli banks and credit cards with `israeli-bank-scrapers`.
  Credentials are in 1Password and read with the `op` CLI, one per-field `op read` per fetch.
- Several accounts per provider are chosen with the `itemName` parameter. It is validated at the
  tool boundary and again in `ScraperClient` against the safe-name charset `OP_NAME_PATTERN`
  (`mcp-servers/israeli-banks/src/op-name.ts`): letters and digits in any script, space and
  `._()-`; no `/`, quotes, `$;|&`, control characters or a leading `-`. Every `op read` is an
  argv `execFileSync`, never a shell string.
- **Injected credentials.** `ScraperClient` optionally takes a `credentials` bundle
  (`{itemName: {field: value}}`) in its constructor config. When it is set, `getCredentials()`
  looks the item up there and **never calls `op`**: that is how the app's sync worker
  (`scripts/sync-cli.ts`) runs with the credentials it already holds. The MCP server never passes
  `credentials`, so it keeps the per-fetch `op read` ([Credentials](#credentials)).
- **Browser `args`.** `ScraperClient` also takes `args` (Chromium flags for `puppeteer.launch`).
  Only the sync worker sets them, to `WORKER_BROWSER_ARGS` (`--remote-debugging-pipe`,
  DECISIONS #85); the MCP server and the fallback scripts keep the default launch.
- **Dates.** MCP date inputs are strict `YYYY-MM-DD` (`parseDate`), and `endDate` is INCLUSIVE
  (`parseEndDate`) because the scraper filters `txnDate <= endDate`. Both bounds are Israel
  wall-clock instants: `parseDate('2026-05-01')` is `2026-04-30T21:00:00.000Z` in summer, and
  `parseEndDate` the last millisecond of that Israel day. Every scraper stamps a row with the
  scraping host's LOCAL midnight and filters on those instants, so a UTC-midnight start would sit
  3 h after the first day's rows and drop that day.
- The date helpers are an in-workspace COPY, `mcp-servers/israeli-banks/src/israel-day.ts`, of
  `src/sync/calendar.ts`'s. This workspace compiles with `rootDir: ./src`, and ts-jest cannot load
  the CJS-root `calendar.ts` from this ESM workspace, so the mirrored DST-edge test tables are the
  only agreement guard: keep the two in step.

### YNAB: the client, and YNAB's own MCP server

- The app, the worker, the demo and the scripts talk to the YNAB API through `YnabClient`
  (`src/ynab/ynab-client.ts`). The app passes the token from the credentials note; called with
  none, as the scripts do, the client reads it with one bounded `op read` of
  `op://YNAB-Automation/ynab_api_token/password`.
- This project has no YNAB MCP server (DECISIONS #156, which supersedes #148). Its own was
  removed once YNAB ran one: `https://api.ynab.com/mcp`, connected with
  [YNAB's setup guide](https://support.ynab.com/en_us/mcp-S1wvNaXAMe). The user chooses read-only
  or read and write when connecting, and YNAB gives a read-only connection only its read tools.
  Its rows carry formatted amounts and names, without `import_id` or the ids the matcher uses,
  and YNAB holds it to the API's rate limit (200 requests an hour per token).
- The bank server has no write switch: its fetch writes nowhere, and registering the server is
  the opt-in to its sign-ins.

### Tool annotations

Every tool of every server carries MCP `annotations` (`title`, `readOnlyHint`, `openWorldHint`,
and `destructiveHint` and `idempotentHint` on the writers; the field names are the SDK's
`ToolAnnotationsSchema`).

- `israeli_banks_fetch_transactions` is not read-only, not destructive and open-world: each call
  is a real bank sign-in, which can send an SMS, lock an account or get the address blocked, and
  it changes nothing at the bank (DECISIONS #148).
- A tool is a writer unless it is annotated `readOnlyHint: true` (`isWritingTool`).
- The review server's three readers (`review_list_sessions`, `review_get_rows`, `review_reconcile_status`) are read-only and not open-world; `review_propose` is not
  destructive, idempotent and not open-world (DECISIONS #131).

### Review server

It lets an agent read the running app's waiting review sessions and PROPOSE a payee, a category
and a memo on rows still pending review (DECISIONS #131). It never approves, skips, un-ignores,
imports, closes or syncs, and has no tool that could.

- **What it calls.** Only the running app, over HTTP on loopback: `GET /api/sessions?waiting=1`
  (each account's waiting session, `waitingSessions`; the answer is an object, so an older app
  that answers the plain list is refused), `GET /api/sessions/<id>`, and the row PATCH carrying
  `agentProposal: { reason, confidence }`, and `GET /api/reconcile` for `review_reconcile_status`
  (each account's balance-check state, difference and balances, never a row; DECISIONS #155).
  No file access, no credentials, no YNAB, no bank.
  `mcp-servers/review/src/guards.test.ts` holds that by reading the source.
- **Where the app is.** `YNAB_SYNC_APP_URL` (default `http://127.0.0.1:3141`) names it.
  `resolveAppUrl` (`app-url.ts`) accepts only `http://127.0.0.1:<port>` or
  `http://localhost:<port>` and otherwise stops the server at start, naming the variable, never
  the value. It mirrors `src/sync/ynab-base-url.ts` (across the rootDir boundary): keep the two
  in step.
- **The same-origin guard is passed, not changed.** Node's `fetch` sends the URL's loopback
  `Host` and neither `Sec-Fetch-Site` nor `Origin`, which is the guard's case for a program on
  this machine. Redirects are refused (`redirect: 'error'`), and session and row ids are checked
  against `^[A-Za-z0-9_-]{1,128}$` before they shape a path.
- **The rules live in the app.** `applyRowPatch`'s agent branch (`web/src/lib/row-patch.ts`,
  `AGENT_MESSAGES`) takes only `payeeName`, `categoryId` and `memo` beside the marker, only on a
  `pending` row. It never clears a field, never sets a transfer's payee or category or a split's
  single category, requires a category from the snapshot (an empty snapshot included) and applies
  the income-only rule. It writes `categoryName` from the snapshot and marks each changed field
  (`categorySuggestion.source: 'agent'`, `agentPayee`, `agentMemo`). Confidence is `low` or
  `medium`, never `high`.
- **Never trusted unseen.** A row where the agent still owns any field is never auto-approved and
  is always in "Needs review" (`isTrustedSuggestion`). A payee change lowers the sync's
  suggestion for the earlier payee to the agent's confidence. An approval from a tab that has not
  seen the latest proposal (its `agentRevision`) is a 409, and the tab reloads.
- **Text checks.** Agent confidence is one of `AGENT_CONFIDENCE_LEVELS` (`low`, `medium`).
  `hasUnsafeAgentText` refuses C0 and C1 controls, DEL, U+2028/2029, U+202A–202E and
  U+2066–2069, and allows U+200E/200F. The server's own checks are advisory; its copy of the
  ranges stays in step with `UNSAFE_AGENT_TEXT_RANGES` in the app.
- **Limits.** 25 rows per `review_propose` call, a required reason per row (≤ 500), payee ≤ 200,
  memo ≤ 500, none of them blank and none with control characters, line separators or direction
  overrides. Unknown keys in a proposal (an approval, a status) refuse the call by name. A row the
  app refuses (409 or 400) is reported with the app's text and the next row is still sent; an app
  that stops answering stops the call, and the rest are reported `not sent`.
- **Prompt injection.** Bank descriptions and memos reach the agent through `review_get_rows`.
  Other people wrote them, so they are prompt-injection input. Do not give the same agent a
  connection to YNAB's server with write access (connect it read-only) or a shell: the app's routes accept any program on this machine, so an
  agent with a shell can approve and import. [agents.md](../agents.md) shows how to limit a Claude
  Code session (`--no-chrome --strict-mcp-config --mcp-config`, `--tools ""`, then `/mcp` must
  list only `review`, so YNAB's server is not in that session) or Claude Desktop (computer use,
  the browser extension and web-reaching connectors off in the review chat) to the review
  server, and in Claude Desktop a read-only connection to YNAB's server.
- It is registered like the others (`.mcp.json.example`, or the README's per-client snippets).
  After pulling a change, rebuild the server AND the app (`npm run app -- --build`).

### Developing a server

- Both servers are TypeScript compiled with `tsc` to `dist/` (ESM, `"type": "module"`).
  The entry points are `mcp-servers/*/src/index.ts`; tools use `@modelcontextprotocol/sdk` over
  stdio.
- **The `tools.ts` pattern.** Tool schemas (`TOOLS`) and dispatch (`handleToolCall`) live in each
  server's `src/tools.ts`, testable without a stdio transport. `index.ts` is a thin bootstrap: it
  builds the client, wires `ListTools`→`TOOLS` and `CallTool`→`handleToolCall`, and connects the
  stdio transport. To add a tool, add its schema and a branch to `handleToolCall`, then rebuild.
- **After changing server code, run `npm run build` and restart the MCP connection** before the
  client picks up the change.
- **Registering.** A client runs each server as `command: node`, `args: [".../dist/index.js"]`,
  with `ISRAELI_BANKS_VAULT` or `YNAB_SYNC_APP_URL` in its environment.
- Claude Code reads a project's `.mcp.json` (copy `.mcp.json.example`) or what `claude mcp add`
  writes; it does not read `mcpServers` from a `settings.json` or `settings.local.json`
  (DECISIONS #143). The README's "For AI agents" section has the same servers for Claude Code,
  Cursor (`.cursor/mcp.json`), Codex CLI (`[mcp_servers.<name>]` in `~/.codex/config.toml`) and
  VS Code (`.vscode/mcp.json`, top-level `servers`). `src/ci/agent-docs.test.ts` keeps those
  snippets parsing and pointing at real entry files. Their vault and item names are examples the
  reader replaces. [agents.md](../agents.md) walks through the demo with the review server.
- **Tests.** `npm run test` inside `mcp-servers/israeli-banks` or `mcp-servers/review`, or `npm run test --workspaces` from the root. The review server's tests run
  against a fake app on an ephemeral loopback port (never 3141); its cross-layer test against the
  real routes is `web/src/scenarios/agent-proposal.scenario.test.ts`. israeli-banks also carries
  a provider-registry agreement suite that pins the provider lists that must stay in step (the
  tool schema's enum, the scraper-client mapping and others) against each other.

## Configuration

**One runtime validator** (DECISIONS #122). The four `config/*.schema.json` schemas are enforced
at load by ONE validator, `src/sync/config-files.ts` (`readConfigFile`, `checkConfigDocument`,
`reportConfigFile`). The web server (accounts, and `web/src/lib/config-status.ts` for the
dashboard's notice and its "Configuration files" list) and the worker (the rules loaders) both
use it.

- Missing is a state; an unknown key (`additionalProperties`) is a warning.
- Anything else is a `ConfigFileError`. Its message names the file, at most five JSON-pointer
  paths with the schema's words, and the fix, never a value (an alias key is shown as its entry
  number).
- The alias store keeps its own lenient reader (DECISIONS #69); its entry-level problems are
  warnings on the dashboard.
- The schemas are loaded by a dynamic `import()` of the JSON files, so a schema change is a
  runtime change.

**The schema and seed contract test.** `src/sync/config-schemas.test.ts` (Jest, Ajv
`strict: true`, draft-07) compiles each of the four `config/*.schema.json` files, asserts its
committed `*.example.json` validates, and asserts one hand-written invalid document fails at a
hard-coded `instancePath` and `keyword`. So a schema typo, or a seed that drifts from its schema,
is caught. Run it with `npm run test:sync -- src/sync/config-schemas.test.ts`.

**Templates, not seeds** (DECISIONS #92). Every `config/*.example.json` is a copy-me template no
loader reads. A missing `accounts.json` is an EMPTY configuration, never the example.

## Environment variables

| Variable | Read by | Default | Notes |
|---|---|---|---|
| `ISRAELI_BANKS_VAULT` | The israeli-banks MCP server; `scripts/fetch-hapoalim.ts` and `scripts/onezero-get-token.ts` | `Finance` in the MCP server (`mcp-servers/israeli-banks/src/index.ts`, `scraper-client.ts`); `YNAB-Automation` in the two scripts | The vault holding the per-provider items. Set it to yours (the README example uses `YNAB-Automation`, the web app's default vault). Not read by the web app |
| `ISRAELI_BANKS_SHOW_BROWSER` | The israeli-banks MCP server and the fallback scripts | unset | `true` shows the browser for EVERY provider. The app's worker already shows it for `INTERACTIVE_PROVIDERS` (hapoalim, isracard, amex) |
| `YNAB_SYNC_APP_URL` | The review MCP server | `http://127.0.0.1:3141` | Only `http://127.0.0.1:<port>` or `http://localhost:<port>` (`mcp-servers/review/src/app-url.ts`) |
| `YNAB_TOKEN_REF` | `scripts/migrate-credentials-to-note.ts` | Unset, the migration reads item `ynab_api_token`, field `password`, from the note's vault | Validated as `op://<vault>/<item>/<field>` with the safe-name charset. The web app's YNAB token comes from the credentials bundle, not from this |
| `YNAB_SYNC_OP_VAULT` | The web app's note reader and writer and the migration (`src/credentials/op-location.ts`) | `YNAB-Automation` | The vault of the app's single credentials note |
| `YNAB_SYNC_OP_ITEM` | The same | `YNAB-Sync-Credentials` | The title of that note |
| `YNAB_SYNC_ONEZERO_CLIENT_PEM` | The patched library, in every process that calls OneZero | `<project root>/config/onezero-client.pem` | An absolute path; a relative one is refused. See [OneZero client certificate](#onezero-client-certificate) |
| `YNAB_SYNC_FAKE_CREDENTIALS` | `loadCredentials()` | unset | `1` installs an obviously fake `ready` bundle and never calls `op`. `web/playwright.config.ts`'s `webServer.env` sets it so the e2e suite boots hermetically. Never set it for a real run |
| `YNAB_SYNC_SESSION_RETENTION_DAYS` | The server's session prune | unset (nothing is removed) | See [Session retention](#session-retention) |
| `YNAB_SYNC_PROJECT_ROOT` | The web server (`getProjectRoot`) | a walk up from the working directory | Names the project root outright for a server started outside the tree; it must carry `package.json` and `config/accounts.example.json`, or the request fails loud ([web-gui.md](web-gui.md) has the session I/O) |
| `YNAB_SYNC_TEST_YNAB_BASE_URL` | The sync worker | unset | Test-only and loopback-only (`http://127.0.0.1:<port>` or `localhost`, validated by `src/sync/ynab-base-url.ts`): points the worker's YNAB client at a local fake so `src/ci/worker-spawn.test.ts` runs offline. Never set it for a real run; any other value makes the worker exit 1 before any request. The worker sends the YNAB token there (DECISIONS #73). Demo mode does not use it |
| `YNAB_SYNC_DEMO` | `src/sync/demo-mode.ts` only | unset | Demo mode's switch ([decision 129](../decisions/0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md)). Set to exactly `1` only by `npm run demo` for the server it starts. Never set it yourself: a server started with it and no launcher-made root refuses to boot |
| `YNAB_SYNC_DEMO_YNAB_URL` | Demo mode | — | The demo launcher's stand-in YNAB (`http://127.0.0.1:<port>`). Read only while `YNAB_SYNC_DEMO=1`, honoured only with the demo token and only when it matches the address the launcher recorded in the demo root; ignored otherwise |
| `NEXT_PUBLIC_REAL_SYNC` | The web build | real in a production build; simulated under `next dev` | Inlined at BUILD time; see below |
| `SYNC_DEFAULT_MONTHS` | The server (`envInt`) | `1` | The lookback when a client omits `months`; 1–12. The web UI always sends its dropdown's value, so this affects only direct API callers |
| `SYNC_STAGGER_MS` | The server, which hands it to the worker | `45000` | The same-bank pause; 0 to `MAX_STAGGER_MS` (10 minutes: a longer pause is a typo, not a policy) |
| `YNAB_BUDGET_ID` | `getBudgetId()` (`web/src/lib/budget-id.ts`) | `last-used` | The budget every web YNAB call uses: the sync worker, the import route and the accounts route. Trimmed; blank or unset is `last-used` |
| `E2E_PORT`, `E2E_REALSYNC_PORT`, `E2E_DEMO_PORT` | Playwright | `3141`, `3142`, `3153` | Move the e2e servers, for example beside a running app |
| `DEMO_SCREENSHOTS_CHROMIUM` | `scripts/demo-screenshots.ts`, `scripts/demo-recording.ts` | Playwright's pinned Chromium | Another Chromium or headless-shell executable for the run |

The two vault variables are independent: `ISRAELI_BANKS_VAULT` applies ONLY to the MCP servers
and the fallback scripts, which do their own per-fetch `op read` (argv `execFileSync`, vault and
item names validated by `op-name.ts`). The `Finance` default is the MCP server's alone. The web
app's runtime credential load uses `YNAB_SYNC_OP_VAULT`; the two may point at different vaults.

### `NEXT_PUBLIC_REAL_SYNC`

It selects `/sync`'s runner in client code, so it is ⚠️ **inlined at BUILD time**: setting it only
when the server starts does nothing.

- Production builds (`npm run build`) inline the REAL bank-sync runner by default, through
  `web/next.config.ts`'s `env` block, so `npm run app` needs no special build step.
- `next dev` (Playwright's webServer, `npm run dev:web`) stays on the simulated timer, so CI and
  Playwright never reach a bank.
- An explicit value overrides either default, for example `NEXT_PUBLIC_REAL_SYNC=0 npm run build`
  for a deliberately simulated production build.

A real sync does not need `op` unlocked at the time: `POST /api/sync` reads the credentials from
the bundle loaded at boot and hands them to `scripts/sync-cli.ts` in the stdin `JobSpec`, so the
worker never touches `op`. What it needs is the credentials gate to have loaded at boot
([Credentials](#credentials)). If it is not `ready`, or a needed 1Password item is missing from
the bundle, `startSyncJob` fails fast with no spawn, with a job-level `auth` error naming the
problem (`JobState.error`, DECISIONS #122).

### Integer knobs

`SYNC_DEFAULT_MONTHS` and `SYNC_STAGGER_MS` go through `envInt` (`web/src/lib/env.ts`):

- read at CALL time, so a restarted server sees the current environment;
- trimmed, checked to be an integer and bounded (months 1–12 from `sync-months.ts`; the pause
  0–`MAX_STAGGER_MS`);
- a blank value is the default, silently. A set but invalid one logs ONE
  `[env] NAME="value" is not an integer … — using <fallback>` warning and falls back, so a typo
  never hands the worker a `null` pause or a NaN month count.

### Session retention

`YNAB_SYNC_SESSION_RETENTION_DAYS` switches session retention ON (DECISIONS #125). A session file
holds a sync's bank rows in plain text, and deleting is permanent, so it is opt-in.

- Unset, blank or `0`: nothing is ever removed (the default).
- A whole number from 1 to 36500 (90 is a reasonable choice): a FINISHED session file is removed
  that many days after it finished.
- Anything else removes nothing and logs a warning naming the variable.
- It is read at each prune (boot, and after an import or a close). A run that will remove files
  first logs how many and their finish dates, and afterwards the count, never the ids.
- Whatever the value, these are never removed: an unfinished session, the newest session of an
  account, an account's three newest finished sessions, a session without an account id, and a
  file whose name is not its id (`src/sync/session-retention.ts`).
- A session without `finishedAt` is judged by its file's modification time. Restoring old
  sessions from a backup can set that back, so switch retention off while you restore.

### The worker's environment

The sync worker does not see the server's environment (DECISIONS #130). `startSyncJob` spawns it
with `workerEnv` (`src/sync/worker-env.ts`), an allow-list. It passes:

- `PATH`, `HOME`, the user and shell, the temp directory, `TZ`, the locale (`LANG`, `LC_*`) and
  terminal colour settings;
- what a visible browser needs on Linux: `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`,
  `DBUS_SESSION_BUS_ADDRESS`, `CHROME_DEVEL_SANDBOX`, `FONTCONFIG_FILE`, `FONTCONFIG_PATH`,
  `LD_LIBRARY_PATH`, `XDG_*`;
- the Windows basics;
- proxy variables in either case (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`,
  `AUTO_PROXY`; a proxy URL can carry the proxy's credentials and is passed on purpose), with the
  certificate variables a proxy may need (`SSL_CERT_FILE`, `SSL_CERT_DIR`,
  `NODE_EXTRA_CA_CERTS`, `NODE_USE_SYSTEM_CA`, `NODE_USE_ENV_PROXY`);
- a few harmless `NODE_*` settings and `PUPPETEER_*`;
- the app's variables the worker reads: `YNAB_SYNC_ONEZERO_CLIENT_PEM`,
  `YNAB_SYNC_TEST_YNAB_BASE_URL`, and demo mode's `YNAB_SYNC_DEMO` and `YNAB_SYNC_DEMO_YNAB_URL`
  (a demo sync needs both).

Everything else is dropped:

- `NODE_OPTIONS` (the worker's loader is on its own command line);
- `DEBUG` and `DEBUG_*`: with `DEBUG=puppeteer:*` Puppeteer logs every browser message, a typed
  password one character per event. Debug a scraper with a fallback script in your own terminal
  instead;
- any name that looks like a secret (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `OP_*`, cloud
  credentials).

The other variables in the table are read by the server, which hands the worker what it needs in
the JobSpec. A variable you want the worker or its browser to see must be on that list:
`src/ci/worker-env.test.ts` fails when the worker's code reads one that is not.

## Account mapping

`config/accounts.json` maps YNAB accounts to providers. It is gitignored (real ids): copy
`config/accounts.example.json` to create it, and validate it against
`config/accounts.schema.json`.

```json
{
  "budgetName": "Dashboard header label (optional)",
  "mappings": [{
    "ynabAccountId": "uuid",
    "ynabAccountName": "Human readable name",
    "provider": "hapoalim|oneZero|max|visaCal|isracard|amex (the providers the app syncs, nothing else)",
    "itemName": "1Password item name (optional)",
    "providerAccountNumber": "Card last digits — REQUIRED when the login returns several cards (the worker never guesses): matched by DIGIT SUFFIX; a miss or an ambiguous multi-card login fails that account loudly, naming the scraped cards masked to their last 4",
    "owner": "Any name, for example Shared, Alex or Sam (optional — dashboard owner pill; defaults to Shared)",
    "kind": "bank|card (optional — dashboard grouping; derived from provider if omitted)"
  }]
}
```

`owner`, `kind` and `budgetName` power the Dashboard and are all optional.

**How the web loader reads it** (DECISIONS #122). `web/src/lib/accounts-config.ts` never reads
the example and never reads a file in part. It goes through `src/sync/config-files.ts`, which
checks the live file against `config/accounts.schema.json` (Ajv, compiled once, a runtime
dependency of the root and of `web/`).

- An absent `accounts.json` is an EMPTY configuration with status `missing`. The dashboard's
  `<h1>` is "No accounts configured yet", naming the example to copy, and the "Sync sessions"
  link stays (the credentials-gate and sessions-empty e2e specs assume both).
- A file that cannot be read (EACCES and EIO included), is not JSON or breaks the schema is an
  EMPTY configuration with status `invalid` and a reason (`GET /api/dashboard`'s `configStatus`
  and `configReason`); the page's `<h1>` is "config/accounts.json cannot be used".
- A key the schema does not know is a warning, never a failure.
- Every message names the file, at most five JSON-pointer paths (or a line and column for a
  syntax error) and the fix, never a value from the file.

**For a sync.** `loadSyncAccounts()` returns `{ ok: true, mappings }` or
`{ ok: false, reason: 'missing' | 'invalid', message }`. `startSyncJob` turns `{ ok: false }`, or
a request none of whose ids is in the file, into a pollable terminal job with a job-level
`config` error and NO accounts (`JobState.error`); `/sync` paints every planned row from it.

**What the schema requires.** A lowercase UUID-shaped `ynabAccountId` and at least one mapping, so
test fixtures use ids like `aa000001-0000-4000-8000-000000000001`. Its `provider` enum is exactly
the providers the app syncs (`SYNC_PROVIDERS` in `src/sync/sync-providers.ts`, DECISIONS #147),
not the scraper library's seventeen. An account mapped to another bank makes the file `invalid`
with the words "must be a provider the app syncs (hapoalim, oneZero, max, visaCal, isracard or
amex): the app cannot sync another bank or card, so remove the account or change its provider"
(`ENUM_WORDS` in `config-files.ts`). The worker's own "cannot sync provider" refusal stays as the
backstop.

## Provider rules

The sync worker classifies every fetched row with config-driven rules **before** review. Nothing
rules-driven imports without approval: a rules-marked transfer row is pre-filled but un-approved,
gated by the same `rowIsApprovable` as a hand-marked transfer.

### The rules file

- The gitignored live `config/provider-rules.json` is the ONLY rules source, checked against
  `config/provider-rules.schema.json`. The committed `config/provider-rules.example.json` is a
  generic copy-me template no loader reads (DECISIONS #92).
- A missing file means no rules: it is logged once to the worker's stderr and listed in the
  dashboard's collapsed "Configuration files" list (no notice: a missing rules file is a valid
  state).
- The engine's test suites run on `src/sync/test-support/fixtures/provider-rules.json`, a rule set
  in pseudonyms.

### Rule groups, per provider

- `transferRules`.
- `memoPayeeRules`: Hapoalim's `לטובת:` and `עבור:` payee extraction, and self-transfers.
- `cardTransferRules`: a rule with a `memoLast4` comes before a general one. The card id is read
  by `extractCardRefLast4` from the memo's `מזהה`-labelled number, else from its LAST run of 4 or
  more digits, never the first, because a leading date, amount or receipt number would win and
  the specific rule would miss. Hapoalim's general `ישראכרט` fallback is ANCHORED
  (`^ישראכרט$`), so an unknown card's payment, or a wrongly extracted id, lands in review instead
  of being attributed to the wrong card.
- `ccSplitRule`: same-date pairs, the smaller to one card and the larger to another; a row that is
  not part of a pair stays REGULAR for review and is never guessed. A rule set can instead route
  an id-less card payment with a `cardTransferRules` entry. A rule that targets a card closed in
  YNAB fails that provider's sync: remove or retarget it (DECISIONS #80).
- `categoryRules` and `skipRules`.

### Target accounts

Targets are YNAB account **names**, resolved once per run in `sync-cli` through `getAccounts`.

- A target matches the budget's account name after ONE normalisation applied to both sides
  (`normalizeAccountName`: Unicode NFC, runs of whitespace, a non-breaking space included,
  collapsed, then trimmed; DECISIONS #126). A double space, a trailing space or a Unicode-form
  difference does not break a rule. Nothing else is folded: case, other characters and the
  `(A)`/`(OZ)` suffix must still match.
- Every lookup goes through `lookupTarget` (`src/sync/account-names.ts`), and the row shows the
  budget's own spelling.
- Two OPEN accounts that normalise to the same name make a target **ambiguous**: it fails loud,
  with a message that says so, and never guesses.
- A target that names a closed account is reported `(closed in YNAB)`.
- **The owner renames accounts, so never retype a target from memory.** Copy it from the live
  list (`GET /v1/budgets/last-used/accounts`), or run the read-only preflight
  `npx tsx scripts/check-provider-rule-targets.ts --run`. It prints each target as resolved,
  resolved after normalisation (tidy the file), ambiguous or missing (with close names), and
  exits 1 on a missing or ambiguous one; without `--run` it only prints its plan.

### Fail loud

Stale target names once disabled card-payment rules silently for months, so a rule that cannot
work fails loud.

- **A broken file.** A present but broken live file (unreadable, bad JSON, against the schema
  through `src/sync/config-files.ts`, an unknown group key, an empty pattern, an invalid regex)
  throws a `ConfigFileError` naming the file, the place and the fix, never the pattern, which can
  hold a value. The worker emits one `job-error` (type `config`) BEFORE any account syncs, then
  exits 0. A key the schema does not know, inside a rule, is a warning; the engine still refuses
  an unknown rule GROUP.
- **Targets.** After `runSyncJob` (`src/sync/sync-cli-core.ts`) fetches the accounts, every name
  from `collectTransferTargetRefs(providerRules)` (all four transfer-carrying rule shapes) must
  resolve against the open accounts through `lookupTarget`.
- **Scoped per provider.** An unresolved target fails ONLY that provider's accounts in the job:
  one redacted `account-error`, errorType `config` (DECISIONS #122), naming every unresolved
  provider, group and target of that provider. The other providers still sync, and a
  target-failed account never counts as having signed in to its bank for the pause.
- A reference for a provider NOT in the job is one stderr diagnostic: the rules file carries every
  provider's names, so an Isracard-only sync must not fail on a Hapoalim rename.
- A YNAB-side account rename blocks THAT provider's syncs until the file is updated, by design.
  The per-row `resolveDirectives` degrade and its stderr diagnostic remain only as an unreachable
  backstop.

### The engine

`src/sync/provider-rules.ts` is pure: `classifyProviderRows` gives 5 directive kinds, with a
batch-aware cc-split, and `resolveDirectives` maps names to ids.

- **Classification runs BEFORE matching.** `run-account-sync` classifies the FULL fetched set in
  one call, in fetch order, so the batch cc-split sees every row. It builds a by-object-identity
  `Map<ProviderTransaction, ResolvedRowDirective>` and threads it into `matchTransactions` through
  `MatchOptions.directives`.
- The SAME map goes to `createSyncSession({ directives })`. When it is given, every new row and
  pending match must be in it: a missed lookup throws `directive lookup missed for …` instead of
  misaligning a transfer target.
- `ResolvedRowDirective` lives in `src/sync/types.ts`, so the webpack-bundled `session-writer.ts`
  never imports the engine (**no `next.config.ts` alias is needed — keep it that way**).
- Directives apply in `createSyncSession` BEFORE alias and history. A payee override re-enters
  alias and history under the new name and sets `payeeSource: 'rule'`; the import route
  **excludes** such rows from alias capture, because a rule-renamed generic bank description must
  not become a learned alias.
- Skips partition only NEW rows (a pending match already exists in YNAB). Every provider gets an
  unconditional future-dated skip; "today" is `israelYmd(now)`, the same Israel wall-clock
  conversion `parseProviderDate` applies to every `tx.date`.
- Category directives resolve emoji- and whitespace-tolerantly and fall through on ambiguity.
  Their suggestions carry `source: 'rule'` (a neutral "Rule" chip in review).

### Category rules

A provider-INDEPENDENT fallback for merchant conventions ("bakeries → Groceries"), beside the
per-provider groups.

- **Config.** The gitignored live `config/category-rules.json` only (one ORDERED list; a missing
  file means no conventions), checked against `config/category-rules.schema.json`. The committed
  `config/category-rules.example.json` is a template no loader reads (DECISIONS #92).
- **Validation.** The same fail-loud rules: the schema through `config-files.ts`, then an empty
  pattern, an invalid regex or an unknown key → a `ConfigFileError` naming the rule by position,
  never its pattern. `scripts/sync-cli.ts` loads it fail-fast beside the provider rules, before
  any account syncs.
- **Engine.** The pure `src/sync/category-rules.ts` compiles the patterns `iu` once per session and
  also hosts the emoji- and whitespace-tolerant `findCategoryByName`. The fs loader is
  `src/sync/category-rules-io.ts` (server and CLI only).
- **Where it applies.** In `resolvePayeeAndCategory`, AFTER alias → exact history → substring,
  and ONLY when the category is still null: a rule never overrides learned data.
- **First match is TERMINAL.** Rules are ordered (restaurants and cafés before bakeries, so
  רולדין → Dining Out). A pattern matches the raw description OR the resolved payee. An
  unresolvable or ambiguous category name yields NO suggestion rather than falling through to a
  later rule: never guess.
- Suggestions carry `source: 'rule'` and medium confidence (the same neutral "Rule" chip).

The provider-rules and category-rules files are the only classifiers, and the sync pipeline
(`scripts/sync-cli.ts`) is the only session creator.

## Credentials

The app reads ONE 1Password secure note, **once**, at boot, instead of calling `op` on every
fetch. The per-item entries (one per bank or card, plus the YNAB token) remain for the MCP
servers, the fallback scripts and the migration.

### The note

- Item `YNAB-Sync-Credentials` (code default in `src/credentials/op-location.ts`; override with
  `YNAB_SYNC_OP_ITEM`) in vault `YNAB-Automation` (code default in the same file; override with
  `YNAB_SYNC_OP_VAULT`).
- A `SECURE_NOTE` whose concealed `credentials` field holds a JSON `CredentialBundle`
  (`src/credentials/types.ts`):
  `{ schemaVersion: 1, updatedAt, ynab: { accessToken }, banks: { [1PasswordItemName]: { provider, fields: {...} } } }`.
- `banks` is keyed by the exact 1Password item name used in `config/accounts.json`'s `itemName`,
  or each provider's default item name (`resolveCredentialItemName`). So the migration refuses an
  item name claimed by two providers (the `bundle-conflict` outcome; its report prints a CONFLICT
  row).
- `schemaVersion` exists so a future incompatible bundle shape is detected and migrated rather
  than misread. `updatedAt` is validated on read: missing or unparseable is a parse error.
- The app only reads the note. The migration script alone writes it.

### The token item

(DECISIONS #162.) What the app obtains itself, a OneZero sign-in's long-lived `idToken`
(`otpLongTermToken`) and the phone it captured, lives in a second secure note in the same vault,
titled `<item>-tokens` (`YNAB-Sync-Credentials-tokens` by default; `YNAB_SYNC_OP_ITEM` moves
both). Its one concealed field, `tokens`, holds
`{ schemaVersion: 1, updatedAt, oneZero: { [itemName]: { otpLongTermToken?, phone? } } }`, keyed
by the OneZero login's item name in the note (`src/credentials/op-token-item.ts`).

- At boot, after the note, the server reads it with one more `op read`, only when the note has a
  OneZero login, and lays its values over that login's fields. Values for a login the note does
  not have, or one that is not OneZero, are ignored.
- A missing item, or a missing field, is "nothing saved yet": the note's own token and phone are
  used (an install from before the item existed). The note is never rewritten to remove them.
- A malformed item fails the load as a `parse` error naming the item; deleting the item in
  1Password is the fix (the note's token is used again, and the next sign-in saves the item).

### Boot: one prompt

- `web/src/instrumentation.ts`'s `register()` runs once, before any request is served, and calls
  `loadCredentials()` (`web/src/lib/credentials.ts`). That does the app's ONE
  `op read "op://<vault>/<item>/credentials"` (through `src/credentials/credential-store.ts`'s
  `loadCredentialBundle`) and parses and validates the JSON into an in-memory store on
  `globalThis` (Next dev splits route bundles, as for `sync-jobs.ts`'s job registry).
- Every 1Password biometric prompt the run needs happens here, in the terminal running the server.
- **`loadCredentials()` is single-flight.** Concurrent callers share ONE in-flight promise on
  `globalThis`: two "Unlock & Retry" clicks, or two tabs, are one prompt. The promise is dropped
  when it settles, so this is not a cache.
- A successful real load **registers the bundle's values with `redact()`**
  (`collectSecretValues`), so the web process scrubs them from boot. Fake-credentials mode
  registers nothing.
- `getYnabToken()` and `getBankCredentialsMap()` read from that store afterwards.

### Saving the token item

`updateBankField()` accepts only `otpLongTermToken` and `phone` on a OneZero login and throws for
anything else (DECISIONS #162). It edits the entry in memory, then writes the whole token item:
`op item list` of the vault; with no item of that title, `op item create --template /dev/stdin`;
with one, `op item get <id>` → patch its `tokens` field → `op item edit <id> --template
/dev/stdin` (`setOpItemField`); with two, it refuses and names them. Values travel only on stdin.
It never calls `writeNote`, so a save never sends a bank password. A failed write sets the
`dirty` flag; `persistPendingChanges` (the gate's "Retry save", and the reload guard) writes the
token item again.

### The migration script's write

The migration script (`scripts/migrate-credentials-to-note.ts`) writes the note with
`src/credentials/op-note.ts`'s `writeNote`, always through stdin, never with a secret on argv
(DECISIONS #130). The app never calls it.

1. It lists the vault once (`op item list`). Only `id`, `title` and `updated_at` are kept; the
   rest of each entry, `additional_information` included, is parsed and dropped. Empty output is
   an error (a real empty vault prints `[]`).
2. It renames the live note `<item>-previous` (`op item edit <id> title=…`, the form the app has
   always used; `--title` would do the same and is not used).
3. It creates the new note under the real name.
4. Only then does it delete the old one by id (`op item delete` moves it to Recently Deleted for
   30 days).

After ANY failed step it lists the vault again and acts on what is there, timeout or not, because
`op` can fail after its change landed. A step that landed carries on; a create that did not land
is undone by renaming the old note back. No message says "nothing was changed" unless that
listing showed it.

So no single failure leaves the note missing. Two failures in a row, or the process dying between
the set-aside and the create, can leave it only under `<item>-previous`, which the next write
completes and the next boot names.

These are refused at the start of every write, each message saying which copy to keep: two notes
with the real title (two saves at once; there is no lock between the app and the migration
script), and any `<item>-new` (an older save order wrote one, and it may be the NEWER copy).
Every message names titles, ids and dates, never a value.

### Every `op` call is bounded

(DECISIONS #130.) `OP_TIMEOUT_MS` is 120 s in `src/credentials/op-exec.ts`, time for a person to
answer the 1Password prompt. The child is killed with SIGKILL at the bound: SIGTERM does not stop
a child that ignores it, and `execFileSync` waits for the child to exit.

- No environment variable changes the bound. Tests use `__opExecWithTimeoutForTests`, and
  `__setOpProcessRunnerForTests` to check the options `defaultExec` passes without starting a
  process.
- A timeout is an `OpTimeoutError`: "1Password did not answer within 120 seconds, so the app
  stopped waiting. …". The boot read turns it into a `CredentialReadError` (the gate's `read`
  kind, "Unlock 1Password & Retry") naming the note; a failed write-back is the `dirty` state with
  "Retry save".
- The bound is per call, and a save makes several calls, so a save that times out at several
  steps can hold the server for several minutes.
- When the boot read answers that the note is missing or that more than one item matches, the
  reader lists the vault once (1Password is unlocked then, so there is no second prompt) and names
  what it finds: the copy an interrupted save left and how to rename it back, or the two notes and
  which to keep. It never reads the credentials from a copy.
- The bank MCP server's own `op read` (`scraper-client.ts`) and the YNAB client's
  (`src/ynab/ynab-client.ts`) have the same 120 s bound, `OP_READ_TIMEOUT_MS`.

### The gate

`web/src/components/credentials-gate.tsx` wraps the whole app (`web/src/app/layout.tsx`) and
blocks rendering `children` until the store's status is `ready`.

- While `unloaded` or `loading` it polls `GET /api/credentials/status`.
- On `error` it shows the redacted error message and an "Unlock 1Password & Retry" button that
  calls `POST /api/credentials/reload` (it re-runs the one `op read`, so it can prompt again).
- `POST /api/credentials/persist` retries a pending `dirty` write-back.
- Once `ready` it keeps the `dirty` banner fresh with a 45 s poll and a refetch on window
  `focus`.
- **`refresh()` coalesces, never drops.** A call landing while a `/status` read is in flight (a
  focus during a poll, or Retry's refetch after its POST) shares that read's promise and triggers
  exactly one follow-up read after it, never two reads at once.
- The periodic poll tick is the exception: it SKIPS while a read is in flight, because coalescing
  it turned a slow not-ready read into back-to-back reads.
- The in-flight ref is cleared synchronously with the loop's stop check, not in a `.finally`: a
  caller landing in that one-microtask gap would otherwise get an already-settling promise and
  leak the pending flag.
- None of these routes ever returns a bundle value, only the `CredentialStatusProjection`
  (status, errorKind, errorMessage, dirty, bank item **names**). Every `errorMessage` and
  `pendingPersistError` is `redact()`ed before it is stored, because a `CredentialReadError`
  embeds the literal `op://` reference and `execFileSync`'s captured `op` stderr.

### First-time setup

`npm run setup:credentials [-- --force]` is an alias of
`npx tsx scripts/migrate-credentials-to-note.ts [--force]`. The script's name comes from moving
existing per-item credentials, and it is still how a first note is made.

- It reads the per-item 1Password credentials (driven by `config/accounts.json`'s mappings) and
  the YNAB token, and assembles a `CredentialBundle` (pure logic in
  `src/credentials/migrate-core.ts`: `planCredentialReads` → `assembleBundle` →
  `formatMigrationReport`).
- It writes the note; `--force` replaces an existing one through `op-note.ts`'s set-aside →
  create → delete order. With no note but an interrupted save's `<item>-previous` or `<item>-new`
  in the vault it refuses, even with `--force`, and says to rename that copy back first, so the
  fields only it holds are kept.
- It reads the note back and diffs it key by key (`verifyRoundTrip`). It never prints a secret
  value: the report and mismatch types cannot hold one.
- Re-run it whenever `config/accounts.json` gains or loses an account, a provider's password
  rotates outside the app, or you want to rebuild the note from the per-item entries (`--force`).
- **`--force` keeps what only the old note holds** (DECISIONS #89). The per-item entries carry
  only each provider's `CREDENTIAL_FIELDS`, so anything else in the note was written by the app
  (today the OneZero `phone`, saved by the token-refresh dialog after a verified code). `--force`
  reads the note it replaces leniently (`previousBankEntries`: a missing required field does not
  reject it) and keeps every field the fresh readings lack (`carryOverPreviousFields`; same item
  and provider only, and a fresh reading wins). An unreadable old note is warned about and still
  replaced. It logs `Kept "phone" on OneZero from the existing note`, never the value. To drop
  such a field, edit the note in 1Password.
- **`--force` keeps the OneZero token Refresh token saved** (DECISIONS #151). Refresh token saves
  its long-lived `idToken` to the note only, so the per-item `OneZero` entry usually holds an
  older, spent token. The note's `otpLongTermToken` wins over the per-item one when it is an
  `idToken` and the per-item token is not an `idToken` issued later (by its `iat`; a later one
  comes from `scripts/onezero-get-token.ts`). Otherwise the per-item token wins. A rebuild never
  costs a phone call while the saved token is good. Since DECISIONS #162 Refresh token saves to
  the token item, which the app lays over the note at boot, so a rebuild no longer touches the
  token the app uses; these two rules still matter for an install that has no token item yet.

### Test mode

`YNAB_SYNC_FAKE_CREDENTIALS=1` makes `loadCredentials()` install an obviously fake bundle and
skip `op` entirely (no note read, no write-back on `updateBankField`). `web/playwright.config.ts`
sets it for its `webServer`, so the e2e suite never touches 1Password.

A test that runs a stub `op` runs it by absolute path, never by the bare name: under Jest a PATH
set in a test does not reach the child, and the machine's real 1Password CLI would run.

### The per-item entries are still used — do not delete them

The MCP servers (`mcp-servers/israeli-banks`) and the fallback scripts `scripts/fetch-hapoalim.ts`
and `scripts/onezero-get-token.ts` read credentials per fetch (`op read` with argv
`execFileSync`, vault and item names validated by `op-name.ts`, gated by `ISRAELI_BANKS_VAULT`)
and know nothing about the note. The migration also reads them whenever the note is rebuilt.

`ScraperClient` supports both: pass `credentials` in its config (the app's sync worker does) to
use the injected bundle and skip `op`, or omit it (the MCP server) to keep the per-field
`op read`.

## Launcher and doctor

### `npm run app`

`scripts/app.ts` is the single command that runs the app end to end
([dev-process.md](dev-process.md#commands) has the commands).

- When the app is already running, it compares the build stamp the server reports (`build` on
  `GET /api/credentials/status`: the commit and time of the build) with the checkout. When they
  differ and git shows a watched path changed between the two commits (or cannot tell), it says
  to stop that app and run `npm run app -- --build`. It never stops or rebuilds it.
- Before a build it says when `node_modules` is behind `package-lock.json` (`npm install`) or
  lacks a patch (`rm -rf node_modules/<package> && npm install`), and warns on a Node older than
  `engines`. It never runs `npm install` and refuses nothing for these
  ([decision 140](../decisions/0140-the-launcher-says-when-the-running-app-or-install-lags-the-checkout.md)).
- The update steps are in the README's "Updating" section.

### `npm run doctor`

`scripts/doctor.ts`, over `src/launcher/doctor*.ts`
([decision 149](../decisions/0149-npm-run-doctor-says-what-a-first-real-sync-still-needs.md)),
checks what a real sync needs before the first one. It prints one line per check (ok, warning or
problem, with the fix) and exits 1 on a problem. In order:

1. Node against `engines`.
2. `node_modules` against the lockfile and every patch's added lines (`readInstallState`, the
   launcher's check). The fix for a patch is `rm -rf node_modules/<package> && npm install`.
3. The pinned Chrome, installed AND started: a headless launch and close with
   `WORKER_BROWSER_ARGS`, through the Puppeteer `israeli-bank-scrapers` resolves in this checkout.
   A missing build is recognised by `isChromeNotInstalled`, the sync's own rule.
4. Each `config/*.json` through `reportConfigFile`: missing is a state with the copy-me hint (a
   warning only for `accounts.json`), an unknown key a warning, invalid a problem.
5. The OneZero certificate, only when a `oneZero` account is mapped: the loader's checks after
   pinning the path from the project root, and its mode from `stat` only (skipped on win32).
6. Port 3141 (the launcher's probe: free, or this app, is ok).
7. The web build: the running app's stamp against the checkout, or `shouldRebuild` without one.
8. Last, 1Password: ONE `op item list --vault <vault> --format json` through `defaultExec`
   (bounded, SIGKILL), filtered by `listNoteCopies` to the note's own titles. It proves `op` is on
   PATH, signed in and can reach the vault, and whether the note (or an interrupted save's copy,
   or a duplicate) is there, without reading any item's fields. It prints yes/no and counts only,
   never `op`'s output or error text, and says before it runs that 1Password may ask. `--no-op`
   skips it, and under `YNAB_SYNC_DEMO=1` it is refused before any runner is called. `op whoami`
   is not used: it proves only that a session exists, not that the vault and the note are
   reachable.

## OneZero client certificate

OneZero's identity and mobile APIs sit behind Cloudflare, which refuses any client that does not
present the OneZero Android app's mTLS client certificate (DECISIONS #46, #87). The certificate
and its private key are the app's own, identical in every install. **This repository carries
neither** (DECISIONS #119): you supply them in one local file, and only OneZero ever reads it.

### Setup

1. Put the certificate and its private key, as PEM blocks in ONE file, at
   `config/onezero-client.pem`. Either order works. The key may be `RSA PRIVATE KEY` (PKCS#1) or
   `PRIVATE KEY` (PKCS#8), and must not be encrypted. Lines of text around the blocks, as
   `openssl pkcs12 -nodes` writes them, are fine.
2. `chmod 600 config/onezero-client.pem`. The file is gitignored (`config/*`):
   `git check-ignore -v config/onezero-client.pem` names the rule, and
   `src/ci/key-material.test.ts` fails if it ever stops being ignored.
3. To keep it elsewhere, set `YNAB_SYNC_ONEZERO_CLIENT_PEM` to its absolute path. A relative path
   is refused.

A file the group or others can open (`mode & 0o077`, as a plain copy with the default umask is:
0644) still works, but the app says so (DECISIONS #130). Before a OneZero sync or a token refresh,
`prepareOneZeroClientCert` logs one line per run of the server for each path and mode: "The
OneZero client certificate file `<path>` is open to other users of this computer (mode 0644), and
it holds a private key. Run: chmod 600 "`<path>`"". The setup messages below end with the same
sentence. Only the mode is looked at, never the content, and the check is skipped on Windows. The
app never refuses an open file.

Where the certificate comes from: it ships inside the OneZero Android app. Upstream
`eshaham/israeli-bank-scrapers` pull request #1209 describes it and how it was obtained; this
repository does not reproduce it.

### Who reads it, and how each finds it

The patched library reads `YNAB_SYNC_ONEZERO_CLIENT_PEM`, else `config/onezero-client.pem` under
its working directory. Each process sets the variable from its own project root first
(`pinOneZeroClientPemPath`), keeping a value you set:

- the web server's OTP routes (the in-app Refresh token), from `getProjectRoot()`, because the
  server runs from `web/`;
- the sync worker, through its spawn environment (`startSyncJob`), from the same root;
- the MCP server, from its own location (`mcp-servers/israeli-banks/{src,dist}`);
- `scripts/onezero-get-token.ts` and `scripts/probe-onezero-login.ts`, from the repository root,
  before 1Password.

A worker started by hand uses its working directory, as its other config files do. Before a sync
job hands a OneZero account to the worker, the server checks the file itself, so a missing file
never spends a single-use token. The file is read at each OneZero request, never at start, and
parsed again only when its content changes, so a replaced file needs no restart. A chain is sent
in the file's order: put the client certificate first.

### Without the file

OneZero, and nothing else, fails before any request is sent. `/sync` shows the account as failed
with the library's text, for example:

> OneZero client certificate is not set up: the file is missing. Put the OneZero app's client certificate and its private key, as one PEM file, at /path/to/israeli-bank-sync-for-ynab/config/onezero-client.pem (or set YNAB_SYNC_ONEZERO_CLIENT_PEM to the absolute path of that file). See docs/reference/setup-and-integrations.md, section "OneZero client certificate".

Its type is `config` (DECISIONS #122), not `blocked` or `tokenExpired`, so `/sync` lists it in its
configuration panel and there is no Refresh token button. The Refresh token dialog shows "OneZero
is not set up on this computer: its client certificate file cannot be used (the file is
missing). …" and places no call.

Other problems name themselves the same way: "that path is not a file", "the file has no private
key block (RSA PRIVATE KEY or PRIVATE KEY)", "its private key does not belong to its
certificate", "its private key is encrypted, and the file needs it unencrypted", and so on. No
message carries any of the file's content, and the app registers the key with `redact()` when it
loads it.

### When OneZero rotates the certificate

The current certificate expires 2027-10-05. When OneZero rotates it, the in-app refresh says
"OneZero refused the request…" and a sync fails with a non-JSON 403. A request-step refusal can
mean a stale certificate or fingerprint, not a block: check upstream, and send one anonymous
`/devices/token` (no phone call), before waiting (DECISIONS #87). Then replace the local file with
the app's new certificate. The patch does not change.

## 1Password item names

Per-provider items, read by the migration script, the MCP servers and the fallback scripts. A
mapping in `config/accounts.json` names its item with `itemName`; when it does not, the code uses
the default in this table (`resolveCredentialItemName`, `mcp-servers/israeli-banks/src/types.ts`).

| Bank | `provider` key | Code default item name |
|------|----------------|------------------------|
| Bank Hapoalim | `hapoalim` | `Hapoalim` |
| CAL (Visa Cal) | `visaCal` | `CAL` |
| Max | `max` | `Max` |
| Isracard | `isracard` | `Isracard` |
| OneZero | `oneZero` | `OneZero` |
| Amex | `amex` | `Amex` |

The key is the one `config/accounts.schema.json` defines; it accepts exactly these six
(`SYNC_PROVIDERS`, DECISIONS #147). Other names are one deployment's convention, set per mapping:
for example `BankHapoalim`, `VisaCal`, or one item per person such as `Visa-Alex` or
`Isracard-Sam`. They are examples, not defaults.

## No personal data

No personal data goes anywhere in the tree (DECISIONS #92, amended by #107, #121 and #139). The
maintainer's real values live only in the gitignored live files. Everything tracked uses the
pseudonyms and invented values, with one exception: the copyright holder's own name, as copyright
holder (README, `NOTICE`), as the manifests' `author` and as the maintainer in the contribution
grant, and the public repository address. Tests read the name from the root `package.json`, and
it never goes into a commit message.

- **Where it applies:** code, tests, fixtures, docs, decision records, STATUS, commit messages,
  branch names and pull request text.
- **What counts:** names (Hebrew or Latin, in any spelling, reversed as a bank memo shows them),
  card and account numbers, YNAB and bank ids, bank reference numbers and transaction
  identifiers, a real merchant with its amount or date, the employer, the brokerage and fund
  names, addresses, and places tied to a payee. Also payee words that describe one household's
  payments, a locality repeated across examples, a card's co-brand label used as an account name,
  budget category names that describe the household, and a family role used as an example name
  (DECISIONS #121).
- **The pseudonyms:** Alex / אלכס ישראלי and Sam / סאם, cards 7101–7109, YNAB ids `aa00000N-…`,
  Broker / Pension, Employer / מעסיק. Invented values look invented (`30000000950`,
  `cc000001-0000-4000-8000-000000000001`).
- **Invented people:** besides Alex and Sam, the fixtures use only עידו כרמי, ברקן ליאת, רפאלו
  קורן, טל גבע and נורית שפירא as memo or YNAB payees, plus `ישראל ישראלי` as the example
  config's placeholder. Reuse them; a new person is added here first.
- **Card accounts** are named after the issuer, `<Label> - <last4> (<suffix>)`: `Max - 7101 (A)`,
  `VISA - 7102 (A)`, `VISA - 7103 (A)`, `Cal - 7104 (A)`, `Isracard - 7105 (A)` to
  `Isracard - 7109 (A)`, with `(OZ)` on 7107 and 7108 (the table is in DECISIONS #121).
- **Incidents:** a test or write-up built from a live incident keeps the shape (two rows sharing
  one reference, a charge re-keyed when it posts) and invents the numbers, with derived values
  (milliunits, split lines, remainders, import-id tails) recomputed so they still add up.
- **What may stay:** nationwide brands as merchant names (with invented amounts), and generic
  payee words that name no one.
- **Not personal, but not published either** (DECISIONS #118): CI run and job ids, URLs of this
  repository's runs and pull requests, minute-level times of real runs, timing-report file names,
  home paths and machine details, and narrative about the maintainer's household beyond the
  mechanism. A `PR #n`, `#n`, `YNA-n` or commit hash stays only in the decision records
  (DECISIONS #142).

## Workflow

**The standalone app** (primary): `npm run app` → Dashboard → Sync (per-account fetch → match →
rules, history and alias categorisation) → `/review` → approve → Import → a calm Dashboard.
[web-gui.md](web-gui.md) has the screens and the sync pipeline.

**The MCP servers** (optional, interactive) do not import: `israeli_banks_fetch_transactions`
fetches one provider's rows, and the review server proposes on rows a sync left waiting. Rows
reach YNAB only through the app's import, after a person approves them.

## Finding account ids

- Budget: use `last-used`, or set `YNAB_BUDGET_ID`.
- Account ids are not kept in any tracked file. They live in `config/accounts.json` (gitignored),
  and `GET /v1/budgets/last-used/accounts` (or `list_accounts` on YNAB's own MCP server) returns
  the current ones. The
  README's "Find your YNAB account ids" section walks through it.

## Demo mode

`npm run demo` runs the real app on invented data, with no bank, no YNAB account and no 1Password
([decision 129](../decisions/0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md)).
While it runs, its launcher, server and worker refuse any connection off this machine. That guard
is a backstop inside those processes, not a sandbox: the one-time `npm run build` of a first run
runs without it (the build needs no network, DECISIONS #88).

- **Flags:** `--port <n>` (default 3151, or a free port when that is taken; never 3141),
  `--no-open` (print the address instead of opening the browser), `--keep` (keep the temporary
  project root at exit and print its path), `--build` (rebuild the web app first),
  `--root-parent <dir>` (make the root inside `<dir>`, which must be under the OS temp
  directory), `--help`.
- **The build.** It uses the same build as `npm run app` (`web/.next`). It builds only when there
  is none; a stale build is used with a one-line notice. `--build` is refused while port 3141 or
  3151 answers as this app, because a rebuild would replace the build a running server uses. A
  server from this checkout on any other port cannot be detected: stop it before `--build`.
- **The environment.** The launcher passes the server an allow-list of its environment (PATH,
  HOME, temp directory, locale, terminal) plus `YNAB_SYNC_DEMO=1`, `YNAB_SYNC_DEMO_YNAB_URL`,
  `YNAB_SYNC_PROJECT_ROOT` (the temporary root), `YNAB_SYNC_FAKE_CREDENTIALS=1`,
  `SYNC_STAGGER_MS=6000` and `NEXT_TELEMETRY_DISABLED=1`. Nothing else from your shell reaches
  it.
- **The guard report.** Each demo process ends by printing a `[demo-net-guard]` line: how many
  connections it made (all to this machine) and how many it refused.
- **Clean-up.** The launcher removes only a root it made (`removeDemoRoot`, by its marker) or that
  same path made again by a late worker's write (`removeRecreatedDemoRoot`), never a path from
  worker output.
- **Tests.** The real-process demo tests run with tsx's cache off and on a partly warm cache of
  their own: a warm cache once hid that esbuild starts a thread after the network guard.
- **The data.** To change it, edit `src/demo/demo-dataset.ts`; its header says how, and
  `src/demo/demo-dataset.test.ts` checks every row still shows what it was made for.

### The README's screenshots and recording

- **Screenshots.** The README's screenshots are the demo's. To regenerate them, start a fresh demo
  on a spare port (never 3141), run `node --import tsx scripts/demo-screenshots.ts --port <n>`,
  look at each PNG it writes to `docs/images/`, then stop the demo. The script starts nothing,
  refuses a server that is not a demo, and stops at the import dialog without importing.
  Playwright launches the Chromium build it pins; when that build is not installed, set
  `DEMO_SCREENSHOTS_CHROMIUM` to another Chromium or headless-shell executable for the run.
  Change the data or the screens, and the screenshots are due again.
- **Recording.** The README's recording (`docs/images/demo.gif`) is the demo's too. To regenerate
  it, start a fresh demo on a spare port, run
  `node --import tsx scripts/demo-recording.ts --port <n>` (add `--frames <dir>` to get every
  frame as a PNG), look at the GIF and its frames, then stop the demo. It walks the dashboard,
  Sync all, the review and the import, so it uses the demo up: start a new one to record again.
- The browser rule is the same as the screenshots' (`DEMO_SCREENSHOTS_CHROMIUM`; on macOS, Google
  Chrome works: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`). `sharp`, which
  Next.js installs, makes the GIF; nothing else is needed. Keep it at 1280 px wide, 8 to 14
  seconds and well under the guard's 5 MB. A change to a screen the walk passes through makes it
  due again.
